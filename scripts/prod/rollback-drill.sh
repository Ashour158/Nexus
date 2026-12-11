#!/usr/bin/env bash
# Rollback readiness drill.
#
# A rollback you have never tested is a hope. This checks, without touching the
# running stack, that the release recorded as known-good can still be deployed:
# the state file parses, the tag is safe, every image for that tag still exists
# in the registry, and compose renders at that tag.
#
#   scripts/prod/rollback-drill.sh             # verify the recorded target
#   scripts/prod/rollback-drill.sh --execute   # actually roll back now
#   scripts/prod/rollback-drill.sh --tag <t>   # verify a specific tag instead
#
# Exit codes: 0 the rollback target is ready, 1 it is not, 2 nothing recorded.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

EXECUTE=0
TAG=""

usage() { sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --execute) EXECUTE=1; shift ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo
REPO_ROOT="$(pwd)"
STATE_FILE="${NEXUS_STATE_FILE:-$REPO_ROOT/.nexus-last-good}"

PROBLEMS=0
problem() { fail "$1"; PROBLEMS=$((PROBLEMS + 1)); }

step "rollback target"

COMMIT=""
BUILT_AT=""
if [ -z "$TAG" ]; then
  if [ ! -f "$STATE_FILE" ]; then
    fail "no known-good release recorded at $STATE_FILE"
    fail "nothing to roll back to yet. The first successful deploy records one."
    exit 2
  fi
  TAG="$(sed -n 's/^IMAGE_TAG=//p' "$STATE_FILE" | head -n1)"
  COMMIT="$(sed -n 's/^COMMIT=//p' "$STATE_FILE" | head -n1)"
  BUILT_AT="$(sed -n 's/^BUILT_AT=//p' "$STATE_FILE" | head -n1)"
  ok "recorded release: tag=${TAG:-<none>} commit=${COMMIT:-<none>} built=${BUILT_AT:-unknown}"
else
  ok "checking requested tag: $TAG"
fi

[ -n "$TAG" ] || { problem "the state file has no IMAGE_TAG"; }

case "$TAG" in
  *[!A-Za-z0-9._-]*) problem "recorded image tag is unsafe: $TAG" ;;
  *) ok "tag is safe to pass to compose" ;;
esac

# The registry must still serve every image for that tag. A rollback that dies
# on image 12 of 34 is not a rollback.
if [ "$PROBLEMS" -eq 0 ]; then
  IMAGES="$(IMAGE_TAG="$TAG" nexus_compose config --images 2>/dev/null | sort -u | grep -E '/(nexus-[a-z0-9-]+):' || true)"
  if [ -z "$IMAGES" ]; then
    problem "compose renders no Nexus images at tag $TAG"
  else
    count=0
    missing=""
    while IFS= read -r img; do
      [ -n "$img" ] || continue
      count=$((count + 1))
      docker manifest inspect "$img" >/dev/null 2>&1 || missing="$missing
       $img"
    done <<< "$IMAGES"
    if [ -n "$missing" ]; then
      problem "these images for tag $TAG are gone from the registry, so a rollback would fail:$missing"
    else
      ok "all $count images for tag $TAG are still pullable"
    fi
  fi
fi

# The migration snapshot taken before that release is the data rollback point.
if [ -d "${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}" ]; then
  newest="$(ls -1dt "${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}"/pg-* 2>/dev/null | head -n1 || true)"
  if [ -n "$newest" ]; then
    ok "newest database snapshot: $newest"
  else
    warn "no database snapshot on this host; a rollback would restore code but not data"
  fi
fi

if [ "$PROBLEMS" -ne 0 ]; then
  step "rollback NOT ready ($PROBLEMS problem(s))"
  exit 1
fi

step "rollback target is ready"
printf '  tag: %s\n' "$TAG" >&2

if [ "$EXECUTE" -eq 1 ]; then
  step "executing rollback"
  nexus_lock
  IMAGE_TAG="$TAG" NEXUS_DIR="$REPO_ROOT" NEXUS_STATE_FILE="$STATE_FILE" NEXUS_ENV_FILE="$NEXUS_ENV_FILE" \
    sh "$REPO_ROOT/scripts/rollback.sh" || die "rollback failed"
  # A drill host has no public name; ask for the loopback check explicitly so a
  # successful rollback is not reported as unhealthy for want of a domain.
  bash "$HERE/health-gate.sh" --env-file "$NEXUS_ENV_FILE" --local-edge || die "rolled back, but the stack is still unhealthy"
  ok "rollback executed and verified"
fi
exit 0
