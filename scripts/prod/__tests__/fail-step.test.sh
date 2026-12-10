#!/usr/bin/env bash
# Tests for scripts/prod/fail-step.sh.
#
# The point of this file is not coverage. It is that a deliberately broken input
# is shown producing a red from the real helper, for the stated reason, so the
# rollback pairing cannot quietly stop working while still looking green.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROD="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$PROD/../.." && pwd)"

# Stubs standing in for deploy.sh's own reporting and rollback machinery.
step() { :; }
ok() { :; }
fail() { printf 'FAIL %s\n' "$*" >&2; }
CALLS=""
rollback_to_known_good() { CALLS="${CALLS}rollback:$1|"; return "${ROLLBACK_RC:-0}"; }
on_failure() { CALLS="${CALLS}on_failure:$1|"; }

# shellcheck source=scripts/prod/fail-step.sh
. "$PROD/fail-step.sh"

fails=0
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok   %s\n' "$1"
  else
    printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3" >&2
    fails=$((fails + 1))
  fi
}

# 1. A step that succeeds does nothing else.
CALLS=""
fail_step "migrations" true
check "successful step does not report a failure" "" "$CALLS"

# 2. A stop stage fails without rolling back: nothing has been changed yet, so a
#    rollback here would be a second change on top of a failure.
CALLS=""
fail_step "migrations" false
check "stop stage reports the failure and does not roll back" "on_failure:migrations|" "$CALLS"

# 3. A rollback stage rolls back first, then reports. The order is the assertion:
#    reporting first would exit before the rollback ran.
CALLS=""
fail_step "health gate" false
check "rollback stage rolls back before reporting" "rollback:health gate|on_failure:health gate|" "$CALLS"

# 4. A rollback that itself fails must not hide the original failure.
CALLS=""
ROLLBACK_RC=1 fail_step "start" false
check "failed rollback still reports the original failure" "rollback:start|on_failure:start|" "$CALLS"

# 5. The pairing table against the real deploy.sh.
if fail_step_pairing_check "$PROD/deploy.sh"; then
  printf 'ok   pairing table matches deploy.sh\n'
else
  printf 'FAIL pairing table does not match deploy.sh\n' >&2
  fails=$((fails + 1))
fi

# 6. The control: break the pairing on purpose and prove the check goes red for
#    that reason, not for an unrelated one.
BROKEN="$(mktemp)"
trap 'rm -f "$BROKEN"' EXIT
sed 's/fail_step "health gate"/fail_step "helth gate"/' "$PROD/deploy.sh" > "$BROKEN"
out="$(fail_step_pairing_check "$BROKEN" 2>&1)"
rc=$?
check "broken pairing is rejected" "1" "$rc"
case "$out" in
  *'health gate'*) printf 'ok   the red names the broken stage\n' ;;
  *) printf 'FAIL the red did not name the broken stage; got: %s\n' "$out" >&2; fails=$((fails + 1)) ;;
esac

# 7. The same control against the compose validation added to CI. This runs the
#    real check, not a simulation of it: a deliberately broken copy of the
#    production compose file must be rejected by `docker compose config`. Docker
#    is not present in every environment this runs in, and a skip would read as a
#    pass, so an absent docker is a failure with its own message.
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  printf 'FAIL docker is not available, so the compose control could not run. This test requires it.\n' >&2
  fails=$((fails + 1))
else
  broken="$(mktemp)"
  cd "$REPO"
  python3 - "$REPO/docker-compose.prod.yml" "$broken" <<'PY'
import sys
src, dst = sys.argv[1], sys.argv[2]
text = open(src).read()
needle = "  kafka:\n"
assert needle in text, "kafka service not found in the compose file"
text = text.replace(
    needle,
    "  kafka:\n    depends_on:\n      service_that_does_not_exist:\n        condition: service_healthy\n",
    1,
)
open(dst, "w").write(text)
PY
  # The same file list and profile the deploy uses, with the mutated copy
  # substituted for the prod file. Nothing here restates the list: it is read
  # from the one place that decides it, so this control cannot drift from what
  # CI validates.
  . "$PROD/target.sh"
  compose_files=("${NEXUS_TARGET_COMPOSE_FILES[@]}")
  for i in "${!compose_files[@]}"; do
    [ "${compose_files[$i]}" = "docker-compose.prod.yml" ] && compose_files[$i]="$broken"
  done
  env POSTGRES_PASSWORD=x REDIS_PASSWORD=x JWT_SECRET=x MINIO_ROOT_PASSWORD=x \
      KEYCLOAK_ADMIN_PASSWORD=x APOLLO_KEY=x ENCRYPTION_MASTER_KEY=x \
      docker compose "${compose_files[@]}" --profile "${NEXUS_COMPOSE_PROFILE:-prod}" config -q \
      >/dev/null 2>/tmp/compose-broken.err
  rc=$?
  rm -f "$broken"
  check "a dangling depends_on is rejected by docker compose config" "1" "$rc"
  if grep -qi 'service_that_does_not_exist' /tmp/compose-broken.err; then
    printf 'ok   the red names the dangling dependency\n'
  else
    printf 'FAIL the compose red did not name the dangling dependency; got: %s\n' "$(head -3 /tmp/compose-broken.err)" >&2
    fails=$((fails + 1))
  fi
fi

if [ "$fails" -ne 0 ]; then
  printf '\n%d check(s) failed\n' "$fails" >&2
  exit 1
fi
printf '\nall checks passed\n'
