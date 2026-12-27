#!/usr/bin/env bash
# Nexus production health gate.
#
# Blocks until every service in the prod stack is running and passing its own
# container healthcheck, then proves the public edge answers. Exits non-zero if
# the stack is not ready before the timeout, and prints why.
#
#   scripts/prod/health-gate.sh                  # wait up to 600s
#   scripts/prod/health-gate.sh --timeout 300
#   scripts/prod/health-gate.sh --services "auth-service web"
#   scripts/prod/health-gate.sh --local-edge   # a drill: loopback only, and it says so
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

TIMEOUT=600
ONLY=""
EDGE_URL=""
# Loopback is opt-in. It used to happen by itself whenever DOMAIN was empty,
# which meant a host with no public name could report "the edge responds 200"
# from a request that never left the box. The deploy's launch gate must not be
# satisfiable that way; a drill asks for it and the output says which one ran.
LOCAL_EDGE="${NEXUS_EDGE_LOCAL:-0}"

usage() { sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --timeout) TIMEOUT="${2:-600}"; shift 2 ;;
    --services) ONLY="${2:-}"; shift 2 ;;
    --edge-url) EDGE_URL="${2:-}"; shift 2 ;;
    --local-edge) LOCAL_EDGE=1; shift ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo

# `docker compose ps --format json` emits either a JSON array or one object per
# line depending on the compose version. Normalise both into one array.
ps_json() {
  nexus_compose ps --all --format json 2>/dev/null | jq -s 'flatten' 2>/dev/null
}

expected_services() {
  if [ -n "$ONLY" ]; then
    printf '%s\n' $ONLY
    return
  fi
  nexus_compose config --services 2>/dev/null | sort
}

START="$(date +%s)"
DEADLINE=$((START + TIMEOUT))
ATTEMPT=0
LAST_REPORT=""

while :; do
  ATTEMPT=$((ATTEMPT + 1))
  SNAP="$(ps_json)"
  if [ -z "$SNAP" ] || [ "$SNAP" = "null" ]; then
    warn "could not read 'docker compose ps' yet (attempt $ATTEMPT)"
    [ "$(date +%s)" -lt "$DEADLINE" ] || break
    sleep 5
    continue
  fi

  NOT_READY=""
  for svc in $(expected_services); do
    # state/health for this service, or empty when it has not been created
    read -r state health < <(printf '%s' "$SNAP" | jq -r --arg s "$svc" '
      [.[] | select(.Service == $s)] | first
      | if . == null then "missing missing"
        else "\(.State // "unknown") \(.Health // "")" end' 2>/dev/null)
    case "$state" in
      running)
        case "$health" in
          healthy|"") ;;
          *) NOT_READY="$NOT_READY
       $svc: running but $health" ;;
        esac
        ;;
      *) NOT_READY="$NOT_READY
       $svc: ${state:-unknown}" ;;
    esac
  done

  if [ -z "$NOT_READY" ]; then
    if expected_services | grep -x 'crm-service' >/dev/null; then
      # shellcheck source=scripts/prod/crm-capacity.sh
      . "$HERE/crm-capacity.sh"
      crm_capacity running || die "CRM CPU checks failed after startup"
    fi
    ok "all $(expected_services | grep -c .) services are running and healthy (${ATTEMPT} poll(s), $(( $(date +%s) - START ))s)"
    break
  fi

  LAST_REPORT="$NOT_READY"
  if [ "$(date +%s)" -ge "$DEADLINE" ]; then
    break
  fi
  [ $((ATTEMPT % 6)) -eq 1 ] && log "waiting: $(printf '%s' "$NOT_READY" | tr '\n' ';' | sed 's/; */; /g')"
  sleep 5
done

if [ -n "$NOT_READY" ]; then
  step "health gate FAILED after $(( $(date +%s) - START ))s"
  printf 'not ready:%s\n' "$NOT_READY" >&2
  printf '\nrecent logs from the first three unhealthy services:\n' >&2
  printf '%s\n' "$NOT_READY" | sed -n 's/^ *\([a-z0-9-]*\):.*/\1/p' | head -3 | while IFS= read -r svc; do
    printf -- '--- %s ---\n' "$svc" >&2
    nexus_compose logs --tail=20 "$svc" 2>&1 | sed 's/^/    /' >&2 || true
  done
  exit 1
fi

# blueprint-service is a hard precondition, not an ordinary service: every deal
# stage move validates over HTTP against it (deals.service.ts ->
# blueprint-client.ts), so with it down a won/lost move is always refused and
# other moves are refused unless a 45s cache positively knows the transition
# needs no blueprint. A release where it is not healthy is not a release anyone
# can move a deal on, so this fails rather than warns.
expected="$(expected_services)"
if grep -qx 'blueprint-service' <<< "$expected"; then
  BP="$(printf '%s' "$(ps_json)" | jq -r '[.[] | select(.Service == "blueprint-service")] | first | "\(.State // "missing") \(.Health // "")"' 2>/dev/null)"
  case "$BP" in
    "running healthy") ok "blueprint-service is healthy (deal stage validation depends on it)" ;;
    "running ")
      if nexus_compose exec -T blueprint-service wget -qO- http://127.0.0.1:3013/health >/dev/null 2>&1; then
        ok "blueprint-service answers /health (deal stage validation depends on it)"
      else
        fail "blueprint-service is running but does not answer /health. Every deal stage move validates against it: won/lost moves would be refused, and other moves refused unless a 45s cache knows the transition needs no blueprint."
        exit 1
      fi
      ;;
    *)
      fail "blueprint-service is not healthy ($BP). Deal stage moves validate against it over HTTP; do not move a deal on this release."
      exit 1
      ;;
  esac
fi

# The container healthcheck proves each service answers /health on its own
# loopback. This proves a real request gets through the public edge.
#
# resolve_edge_target prints the URL to request, or fails with why. It never
# degrades to loopback on its own: with no domain configured there is no public
# path to test, and reporting a pass from 127.0.0.1 would be a green line on the
# one thing the launch is about.
resolve_edge_target() {
  if [ -n "$EDGE_URL" ]; then
    printf '%s' "$EDGE_URL"
    return 0
  fi
  local domain
  domain="$(dotenv_value DOMAIN "$NEXUS_ENV_FILE")"
  case "$domain" in
    ""|CHANGE_ME*)
      if [ "${LOCAL_EDGE:-0}" = "1" ]; then
        printf '%s' "http://127.0.0.1:3100/health"
        return 0
      fi
      printf 'DOMAIN is not configured in %s, so there is no public edge to test.\n' "$NEXUS_ENV_FILE" >&2
      printf 'Refusing to call a loopback request a public-edge check. Set DOMAIN, pass --edge-url, or pass --local-edge (or NEXUS_EDGE_LOCAL=1) if this is a drill.\n' >&2
      return 1
      ;;
    *) printf '%s' "https://${domain}/health"; return 0 ;;
  esac
}

if ! EDGE_URL="$(resolve_edge_target)"; then
  fail "the public edge was NOT tested: no domain is configured for this host"
  fail "the containers may be healthy, but nothing here proves a request reaches the edge"
  exit 1
fi
case "$EDGE_URL" in
  http://127.0.0.1:*|http://localhost:*)
    warn "testing LOOPBACK ONLY at $EDGE_URL (local drill, not a public-edge result)" ;;
esac

edge_ok=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$EDGE_URL" 2>/dev/null || echo 000)"
  if [ "$code" = "200" ]; then
    ok "edge responds 200 at $EDGE_URL"
    edge_ok=1
    break
  fi
  sleep 3
done
if [ "$edge_ok" -ne 1 ]; then
  fail "edge did not return 200 at $EDGE_URL (last status: ${code:-000})"
  fail "the containers are healthy but the public request path is not; check caddy: docker compose logs --tail=50 caddy"
  exit 1
fi

exit 0
