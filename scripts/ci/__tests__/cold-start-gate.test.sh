#!/usr/bin/env bash
# Tests for scripts/ci/cold-start-gate.sh.
#
# The point of this file is not coverage. It is that a deliberately broken stack
# is shown producing a red from the real gate, naming the container and the
# healthcheck it never reached, so the gate cannot quietly become a step that
# prints green whatever the stack did. The pre-image of this gate had no verdict
# at all, so there is nothing to compare against: what is compared is the gate
# against three states of the same stack.
#
# A fake `docker` stands in for the daemon, because the states that matter (a
# container crash-looping, a healthcheck that never passes, a stack that settles)
# are exactly the states a real daemon takes minutes to reach and cannot be made
# to reach on demand. Everything else is the real script: the real argument
# parsing, the real compose-config parse, the real watch loop, the real verdict.
#
#   bash scripts/ci/__tests__/cold-start-gate.test.sh
#
# Exit codes: 0 all cases behaved, 1 at least one did not.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
GATE="$REPO/scripts/ci/cold-start-gate.sh"
[ -f "$GATE" ] || { echo "FAIL: no cold-start-gate.sh at $GATE" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0

# --- what a sweep prints ----------------------------------------------------
# The green path ends with the sweeper-posture stage, which reads each sweep's
# startup line out of its container log and refuses the run when one printed
# neither of its two lines. A fake stack that prints nothing there makes green
# unreachable, so the fake prints the line the real service prints under the
# posture that was installed. The pairs are read out of
# scripts/prod/sweeper-lines.sh - the same table the gate asserts against - so
# the fake cannot drift from the expectation it is standing in for.
SWEEPS_TABLE="$TMP/sweeps.tsv"
awk -F'|' '/^[a-z][a-z-]*-service\|/ { printf "%s\t%s\t%s\t%s\n", $1, $2, $3, $4 }' \
  "$REPO/scripts/prod/sweeper-lines.sh" > "$SWEEPS_TABLE"
[ -s "$SWEEPS_TABLE" ] \
  || { echo "FAIL: could not read the sweeper table from scripts/prod/sweeper-lines.sh" >&2; exit 1; }

# ─── the fake docker ────────────────────────────────────────────────────────
# States are a file of one JSON object per poll:
#   {"postgres":["running","healthy",0,0], "outbox-relay":["restarting","",3,1]}
# The fourth poll onwards repeats the last entry, so a scenario is written as the
# few states it actually goes through.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<'SHIM'
#!/usr/bin/env bash
# Stands in for the docker CLI. Reads the scenario the test wrote and reports the
# state for the current poll. Nothing here talks to a daemon.
set -uo pipefail
DIR="${FAKE_DOCKER_DIR:?}"
STATE="$DIR/states.jsonl"
POLL_FILE="$DIR/poll"

poll() {
  local n=0
  [ -f "$POLL_FILE" ] && n="$(cat "$POLL_FILE")"
  printf '%s' "$n"
}
advance() { printf '%s' "$(( $(poll) + 1 ))" > "$POLL_FILE"; }

# The state object for the current poll, clamped to the last line.
current() {
  local n; n="$(poll)"
  sed -n "$((n + 1))p" "$STATE" | grep -q . || n=$(( $(wc -l < "$STATE") - 1 ))
  sed -n "$((n + 1))p" "$STATE"
}

compose_ps_json() {
  # One ps --format json is one poll, so this is where the scenario advances. It
  # advances after the answer is built, so the first poll reports the first state.
  local out
  out="$(current | jq -r '
    to_entries[] | {Name: ("nexus-coldstart-" + .key + "-1"), Service: .key,
                    State: .value[0], Health: .value[1], ExitCode: .value[3]}' \
    | jq -s '.')"
  advance
  printf '%s\n' "$out"
}

compose_ps_ids() {
  local svc="${1:-}"
  if [ -n "$svc" ]; then printf 'id-%s\n' "$svc"; return; fi
  current | jq -r 'keys[] | "id-" + .'
}

inspect() {
  local ids=("$@")
  local out="[]"
  for id in "${ids[@]}"; do
    local svc="${id#id-}"
    out="$(printf '%s' "$out" | jq --arg s "$svc" --argjson v "$(current | jq -c --arg s "$svc" '.[$s] // ["running","",0,0]')" '
      . + [{Config:{Labels:{"com.docker.compose.service":$s}},
            RestartCount:$v[2], State:{Status:$v[0], ExitCode:$v[3],
              Health:{Status:(if $v[1] == "" then null else $v[1] end),
                      FailingStreak:(if $v[1] == "unhealthy" then 3 else 0 end),
                      Log:[{Output:("fake health output for " + $s)}]}}}]')"
  done
  printf '%s\n' "$out"
}

if [ "${1:-}" = "volume" ]; then
  # No volumes: the gate's precondition. The test for a dirty project writes one.
  [ -f "$DIR/volumes" ] && cat "$DIR/volumes"
  exit 0
fi

if [ "${1:-}" = "inspect" ]; then
  shift
  inspect "$@"
  exit 0
fi

[ "${1:-}" = "compose" ] || { echo "fake docker: unsupported: $*" >&2; exit 2; }
shift

# Skip the global compose options: -f FILE, --env-file FILE, --profile NAME.
SUB=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f|--env-file|--profile) shift 2 ;;
    version|config|ps|up|pull|build|logs|down|exec) SUB="$1"; shift; break ;;
    *) shift ;;
  esac
done

case "$SUB" in
  version) echo "Docker Compose version v2.29.0" ;;
  config)
    case "${1:-}" in
      --services)
        if [ -f "$DIR/services" ]; then cat "$DIR/services"; else current | jq -r 'keys[]'; fi
        ;;
      --format)
        # Only the healthcheck shape matters to the gate; every service gets one.
        current | jq '{
          services: (with_entries(.value = {
            healthcheck: {test: ["CMD-SHELL", ("wget -qO- http://localhost:3000/health || exit 1 # " + .key)]}
          }))
        }'
        ;;
      *) echo "fake docker: config $*" >&2; exit 2 ;;
    esac
    ;;
  ps)
    case "$*" in
      *--format*json*) compose_ps_json ;;
      *-q*) compose_ps_ids "$(printf '%s' "$*" | sed 's/.*-q *//; s/^-q$//')" ;;
      *) compose_ps_json ;;
    esac
    ;;
  up)
    # up -d --wait ... : report success, then the watch loop takes over. A
    # scenario that wants the datastore phase to fail writes the marker file.
    [ -f "$DIR/up_fails" ] && { echo "fake docker: dependency failed to start" >&2; exit 1; }
    exit 0
    ;;
  pull|build|down) exit 0 ;;
  logs)
    # The last non-flag argument is the service. A sweep prints exactly one of two
    # lines at startup: its positive line when the per-table sweeper grants exist,
    # its named not-started line when they do not. Ticket's positive line is
    # correct in every posture, which is what the `any` row in the table means. A
    # scenario that writes silent_<service> models the failure that stage exists
    # for: a sweep that could not reach its rows and died without saying so.
    svc=""
    for a in "$@"; do case "$a" in -*) continue ;; *) svc="$a" ;; esac; done
    row=""
    if [ -n "$svc" ] && [ -f "${FAKE_SWEEPS:-/dev/null}" ]; then
      row="$(awk -F'\t' -v s="$svc" '$1 == s { print; exit }' "$FAKE_SWEEPS")"
    fi
    if [ -n "$row" ]; then
      positive="$(printf '%s' "$row" | cut -f2)"
      notstarted="$(printf '%s' "$row" | cut -f3)"
      applies="$(printf '%s' "$row" | cut -f4)"
      case "${NEXUS_RLS_POSTURE:-role-only}" in
        policies|enforced) line="$positive" ;;
        *) line="$notstarted" ;;
      esac
      [ "$applies" = "any" ] && line="$positive"
      [ -f "$DIR/silent_$svc" ] && line="sweep thread exited before it reported anything"
      [ -f "$DIR/positive_$svc" ] && line="$positive"
      # Every row is `any` since 2026-12-16, so the wrong-line verdict can no longer be
      # produced by the posture alone. A sweep in `any` mode that prints its
      # not-started line is the same lie in the other direction - it claims it could
      # not reach rows it must have reached - and this models it.
      [ -f "$DIR/notstarted_$svc" ] && line="$notstarted"
      printf '%s\n' "$line"
      exit 0
    fi
    printf 'fake log line for %s\n' "$*" ;;

  exec)
    # The /bff probes run node inside the web container and read back one verdict
    # line. A stack whose rewrites work answers with the service's own error
    # envelope and no session; a scenario that writes bff_missing models the
    # rewrite that is gone, which the browser sees as Next's own HTML 404.
    if [ -f "$DIR/bff_missing" ]; then printf 'HTML 404\n'; else printf 'ENVELOPE 404\n'; fi ;;
  *) echo "fake docker: unsupported subcommand $SUB" >&2; exit 2 ;;
esac
SHIM
chmod +x "$TMP/bin/docker"

# psql is only needed by the posture step, which --skip-setup skips. The gate
# checks for it on PATH anyway, and a check that a tool exists is not a check
# that it works.
cat > "$TMP/bin/psql" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
chmod +x "$TMP/bin/psql"

# ─── the runner ─────────────────────────────────────────────────────────────
run_gate() { # <scenario-dir> [--with-setup] <extra args...>
  local dir="$1"; shift
  local -a args=(--poll-interval 0 --timeout 30 --tag test-sha)
  if [ "${1:-}" = "--with-setup" ]; then shift; else args+=(--skip-setup); fi
  local out rc=0
  out="$(FAKE_DOCKER_DIR="$dir" PATH="$TMP/bin:$PATH" \
    FAKE_SWEEPS="$SWEEPS_TABLE" \
    COLD_START_PROJECT="nexus-coldstart-test" \
    bash "$GATE" "${args[@]}" "$@" 2>&1)" || rc=$?
  # The verdict text is the deliverable, so keep it when asked for: a red that
  # nobody read is how a gate stops meaning anything.
  if [ -n "${COLD_START_TEST_LOGS:-}" ]; then
    mkdir -p "$COLD_START_TEST_LOGS"
    printf '%s\n' "$out" > "$COLD_START_TEST_LOGS/$(basename "$dir").log"
  fi
  printf '%s\n' "$out"
  return "$rc"
}

scenario() { # <name> <states jsonl>
  local dir="$TMP/$1"
  mkdir -p "$dir"
  printf '%s\n' "$2" > "$dir/states.jsonl"
  printf '%s' "$dir"
}

# ─── case 1: a crash loop is named, with its healthcheck ────────────────────
# The shape of the defect this gate exists for: the relay is up long enough to be
# seen, then dies on a connect that throws before it ever listened, and
# restart: always brings it back to die again.
dir="$(scenario relay-crashloop '{"postgres":["running","healthy",0,0],"redis":["running","healthy",0,0],"kafka":["running","healthy",0,0],"outbox-relay":["restarting","",7,1],"web":["running","healthy",0,0]}
{"postgres":["running","healthy",0,0],"redis":["running","healthy",0,0],"kafka":["running","healthy",0,0],"outbox-relay":["restarting","",8,1],"web":["running","healthy",0,0]}')"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'container    nexus-coldstart-outbox-relay-1' \
   && printf '%s' "$out" | grep -q 'healthcheck  wget -qO- http://localhost:3000/health || exit 1 # outbox-relay' \
   && printf '%s' "$out" | grep -q 'cold start: outbox-relay never reached its healthcheck'; then
  echo "ok   crash loop -> red naming nexus-coldstart-outbox-relay-1 and its healthcheck"
else
  echo "FAIL case 1: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 2: a healthcheck that never passes is named ───────────────────────
# --unhealthy-grace 0 asks for the pre-grace behaviour: an unhealthy container is
# fatal on the poll that sees it. The grace is covered by its own case below.
dir="$(scenario web-unhealthy '{"postgres":["running","healthy",0,0],"web":["running","unhealthy",0,0]}
{"postgres":["running","healthy",0,0],"web":["running","unhealthy",0,0]}')"
rc=0; out="$(run_gate "$dir" --unhealthy-grace 0)" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'container    nexus-coldstart-web-1' \
   && printf '%s' "$out" | grep -q 'health       unhealthy, failing streak 3' \
   && printf '%s' "$out" | grep -q 'cold start: web never reached its healthcheck'; then
  echo "ok   unhealthy -> red naming nexus-coldstart-web-1, its healthcheck and its failing streak"
else
  echo "FAIL case 2: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 2b: unhealthy inside the grace, then healthy, is not a red ────────
# A fifty-container cold start can outlast three healthcheck retries on a loaded
# runner with nothing actually wrong. The grace buys that time; it does not
# forgive a container that stays unhealthy, which case 2 covers with grace 0.
dir="$(scenario slow-but-fine '{"postgres":["running","healthy",0,0],"web":["running","unhealthy",0,0]}
{"postgres":["running","healthy",0,0],"web":["running","healthy",0,0]}
{"postgres":["running","healthy",0,0],"web":["running","healthy",0,0]}')"
rc=0; out="$(run_gate "$dir" --unhealthy-grace 180)" || rc=$?
if [ "$rc" -eq 0 ] \
   && printf '%s' "$out" | grep -q 'unhealthy for 0s, inside the 180s grace' \
   && printf '%s' "$out" | grep -q 'every healthcheck healthy, no restarts'; then
  echo "ok   unhealthy then healthy inside the grace -> green, and the poll still named the container"
else
  echo "FAIL case 2b: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 3: a container that restarts and then goes healthy is still red ───
# This is the case a state-only check would pass. The stack is healthy at the end;
# it got there by crashing first, which is the "works by luck" shape the gate is
# supposed to refuse.
dir="$(scenario recovered-by-restart '{"postgres":["running","healthy",0,0],"crm-service":["running","healthy",2,1]}
{"postgres":["running","healthy",0,0],"crm-service":["running","healthy",2,1]}')"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q 'running but restarted 2 time(s)'; then
  echo "ok   healthy after a restart -> red, because a cold start that needed one is not clean"
else
  echo "FAIL case 3: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 4: a clean stack goes green, and only after two clean polls ───────
dir="$(scenario all-healthy '{"postgres":["running","healthy",0,0],"redis":["running","healthy",0,0],"kafka":["running","healthy",0,0],"outbox-relay":["running","healthy",0,0],"audit-consumer":["running","healthy",0,0],"web":["running","healthy",0,0]}')"
rc=0; out="$(run_gate "$dir")" || rc=$?
polls="$(cat "$dir/poll" 2>/dev/null || echo 0)"
if [ "$rc" -eq 0 ] \
   && printf '%s' "$out" | grep -q 'every healthcheck healthy, no restarts' \
   && printf '%s' "$out" | grep -q 'each sweep must print its not-started line' \
   && printf '%s' "$out" | grep -q 'portal download, anonymous: reached the service' \
   && [ "${polls:-0}" -ge 2 ]; then
  echo "ok   clean stack -> green after $polls polls (two clean polls required)"
else
  echo "FAIL case 4: rc=$rc polls=$polls"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 5: a project that already has volumes is refused, not judged ──────
# "From empty volumes" is the whole claim. A gate that ran on a dirty project
# would be reporting on a warm start and calling it a cold one.
dir="$(scenario dirty-project '{"postgres":["running","healthy",0,0]}')"
printf 'nexus-coldstart-test_postgres_data\n' > "$dir/volumes"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 2 ] && printf '%s' "$out" | grep -q 'already has volumes'; then
  echo "ok   pre-existing volumes -> exit 2, refused rather than reported on"
else
  echo "FAIL case 5: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 6: the gate names the healthcheck it read, not one it invented ────
# Guards against the diagnosis drifting from the compose project: the command in
# the red has to be the one compose would run for that service.
dir="$(scenario names-compose-healthcheck '{"postgres":["running","healthy",0,0],"outbox-relay":["restarting","",4,1]}')"
rc=0; out="$(run_gate "$dir")" || rc=$?
if printf '%s' "$out" | grep -q '# outbox-relay'; then
  echo "ok   the named healthcheck is the one from the merged compose project for that service"
else
  echo "FAIL case 6: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 7: a datastore that never gets healthy is named too ───────────────
# The cold path can fail before any application container exists. That red has to
# name the datastore and its healthcheck as well, or the operator is told
# "datastores" and left to guess which one.
dir="$(scenario postgres-never-healthy '{"postgres":["running","unhealthy",0,0],"pgbouncer":["created","",0,0],"redis":["running","healthy",0,0]}')"
touch "$dir/up_fails"
rc=0; out="$(run_gate "$dir" --with-setup --timeout 2)" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'the datastores did not become healthy' \
   && printf '%s' "$out" | grep -q 'postgres): running unhealthy' \
   && printf '%s' "$out" | grep -q -- '--- postgres healthcheck: wget'; then
  echo "ok   datastore never healthy -> red naming the datastore and its healthcheck"
else
  echo "FAIL case 7: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# ─── case 8: the headline names a fatal container, not the first by name ────
# The ebca88e run reported "cold start: analytics-service never reached its
# healthcheck" while keycloak and opensearch were crash-looping. analytics-service
# was simply first in an alphabetical list and still starting: the verdict
# diagnosed the list from the top, so the two containers that made the run red got
# no diagnosis block at all. Ordering is not severity, and this case holds the red
# to naming something that is actually why it is red.
dir="$(scenario fatal-sorts-late '{"analytics-service":["running","starting",0,0],"keycloak":["running","",5,0],"opensearch":["running","",7,0]}
{"analytics-service":["running","starting",0,0],"keycloak":["running","",5,0],"opensearch":["running","",7,0]}')"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'cold start: keycloak never reached its healthcheck' \
   && printf '%s' "$out" | grep -q '=== keycloak ===' \
   && printf '%s' "$out" | grep -q '=== opensearch ===' \
   && ! printf '%s' "$out" | grep -q 'cold start: analytics-service'; then
  echo "ok   fatal sorts after a starting service -> red names keycloak, and both fatal containers get a diagnosis"
else
  echo "FAIL case 8: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# --- case 9: a sweep that printed neither line is a red, and it is named ----
# The posture stage exists for the failure that hid five dead workers behind nine
# green gates: a sweep that could not reach its rows and said nothing about it.
# The fake stack is the only place that state can be produced on demand, so it is
# asserted here rather than left to the first real regression.
dir="$(scenario sweep-silent '{"postgres":["running","healthy",0,0],"redis":["running","healthy",0,0],"kafka":["running","healthy",0,0],"outbox-relay":["running","healthy",0,0],"audit-consumer":["running","healthy",0,0],"web":["running","healthy",0,0]}')"
: > "$dir/silent_billing-service"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'billing-service printed neither its positive nor its not-started line' \
   && printf '%s' "$out" | grep -q 'sweeper posture (each sweep names its state)'; then
  echo "ok   a sweep that printed neither line -> red naming billing-service"
else
  echo "FAIL case 9: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# --- case 10: a /bff path that no longer reaches its service is a red ------
# The rewrite check is what catches the portal Download PDF link and the quote PDF
# fetch pointed at localhost. A fake stack that only ever answers ENVELOPE would
# make that check untestable, so the fake models the missing rewrite too and this
# case holds the red to naming it.
dir="$(scenario bff-rewrite-missing '{"postgres":["running","healthy",0,0],"redis":["running","healthy",0,0],"kafka":["running","healthy",0,0],"outbox-relay":["running","healthy",0,0],"audit-consumer":["running","healthy",0,0],"web":["running","healthy",0,0]}')"
: > "$dir/bff_missing"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'answered with its own HTML 404, so the /bff rewrite that should reach the service is missing'; then
  echo "ok   a /bff path that returns the web origin's HTML -> red naming the missing rewrite"
else
  echo "FAIL case 10: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

# --- case 11: a sweep that prints the wrong line for the posture is a red ----
# The stage has two verdicts: neither line, and the line that belongs to a
# different posture. A sweep that reports its positive line under role-only is
# claiming cross-tenant access that was never installed, which is the same lie in
# the other direction.
#
# Every row in the table is `any` as of 2026-12-16, because every sweep converted. The
# posture can no longer make a sweep print the wrong line, so the fake models it
# directly: a sweep that prints its not-started line while its row says it starts in
# every posture. That is the same lie the posture version caught - claiming it could
# not reach rows it must have reached - and it is the verdict this case holds.
dir="$(scenario sweep-wrong-line '{"postgres":["running","healthy",0,0],"redis":["running","healthy",0,0],"kafka":["running","healthy",0,0],"outbox-relay":["running","healthy",0,0],"audit-consumer":["running","healthy",0,0],"web":["running","healthy",0,0]}')"
: > "$dir/notstarted_approval-service"
rc=0; out="$(run_gate "$dir")" || rc=$?
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'approval-service printed its positive-wrong line under posture role-only'; then
  echo "ok   a sweep that prints the other posture's line -> red naming approval-service"
else
  echo "FAIL case 11: rc=$rc"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails + 1))
fi

echo
if [ "$fails" -eq 0 ]; then
  echo "all cold-start gate cases behaved"
  exit 0
fi
echo "$fails cold-start gate case(s) did not behave"
exit 1
