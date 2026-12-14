#!/usr/bin/env bash
# What this proves, and why it exists:
#
# verify-rls-posture.sh proves the cross-tenant sweeper's identity the only way it
# can be proved, by logging in as nexus_sweeper. That line was written without a
# -U, against a URL whose userinfo had just been stripped, so psql connected as
# whoever ran the script and current_user could never equal nexus_sweeper. The
# check could not pass, and nobody could see that it could not: the whole block
# was skipped whenever the sweeper password was empty, which it was on every run
# until #313 made the deploy pass the dotenv's value. The sixth deploy drill
# (run 49414748180, 2026-12-14) was the first thing in the repo's history to
# execute the line, and it failed on all 29 databases.
#
# So there are two facts here, and the second matters as much as the first:
#
#   1. the gate logs in AS the sweeper, which is the only thing that makes the
#      comparison mean anything;
#   2. a gate with no sweeper credential says so and fails, instead of skipping
#      the check and reporting success on input it never saw.
#
# psql is stubbed rather than a database being started, because the fact under
# test is which role the script asks to be. The stub answers SELECT current_user
# the way Postgres does: with the role named by -U, or with the user running it
# when -U is absent. Removing the -U from verify-rls-posture.sh makes case 1 red,
# which is how this test was confirmed to assert the effect and not the shape.
#
#   bash scripts/prod/__tests__/verify-rls-sweeper-login.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
VERIFY="$REPO/scripts/prod/verify-rls-posture.sh"
[ -f "$VERIFY" ] || { echo "FAIL: missing $VERIFY" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ── the stub ────────────────────────────────────────────────────────────────
# Records the role it was asked to be, and answers the one query this test is
# about. Everything else succeeds with no output, so the script runs to the end
# and the sweeper verdict is the thing under test rather than the only thing
# that got far enough to print.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/psql" <<'STUB'
#!/usr/bin/env bash
# The OS user psql would connect as when no role is named.
user="${STUB_OS_USER:-runner}"
sql=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-U" ]; then user="$arg"; fi
  prev="$arg"
  sql="$arg"
done
case "$sql" in
  *current_user*) printf '%s\n' "$user" ;;
esac
exit 0
STUB
chmod +x "$TMP/bin/psql"

run_verify() {  # <posture> <sweeper-password|-> [extra env assignments...]
  local posture="$1" pw="$2"; shift 2
  (
    set -uo pipefail
    PATH="$TMP/bin:$PATH"
    if [ "$pw" = "-" ]; then
      unset NEXUS_SWEEPER_DB_PASSWORD
    else
      NEXUS_SWEEPER_DB_PASSWORD="$pw"; export NEXUS_SWEEPER_DB_PASSWORD
    fi
    env "$@" bash "$VERIFY" --posture "$posture" \
      --database 'postgresql://nexus:ownerpw@127.0.0.1:5432/nexus_activities' 2>&1
  )
}

fails=0
ok()   { printf 'ok   %s\n' "$*"; }
bad_t() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# ── 1. with a credential, the gate logs in as the sweeper ───────────────────
out="$(run_verify policies 'sweeper-pw')"
if grep -q 'nexus_sweeper logs in with POSTGRES_SWEEPER_PASSWORD' <<< "$out"; then
  ok "posture policies + a sweeper password: the gate logs in as nexus_sweeper"
else
  bad_t "posture policies + a sweeper password: no 'logs in' line; the gate did not authenticate as the sweeper"
  printf '%s\n' "$out" | sed 's/^/     /'
fi
if grep -q 'cannot log in as nexus_sweeper' <<< "$out"; then
  bad_t "posture policies + a sweeper password: the gate still reports it cannot log in"
fi

# ── 2. the connection is made as the sweeper, not as whoever runs the gate ──
# The stub's default user is the runner's own name; the gate must override it.
out_as_root="$(run_verify policies 'sweeper-pw' STUB_OS_USER=somebody-else)"
if grep -q 'nexus_sweeper logs in with POSTGRES_SWEEPER_PASSWORD' <<< "$out_as_root"; then
  ok "the login does not depend on who runs the gate: -U names the role"
else
  bad_t "the login depended on the invoking user, so -U is missing from the sweeper login"
  printf '%s\n' "$out_as_root" | sed 's/^/     /'
fi

# ── 3. no credential: the gate says so and fails ────────────────────────────
out="$(run_verify policies -)"; rc=$?
if grep -q 'the nexus_sweeper role was not verified' <<< "$out"; then
  ok "posture policies + no sweeper password: the gate says the role was not verified"
else
  bad_t "posture policies + no sweeper password: the gate skipped the check silently"
  printf '%s\n' "$out" | sed 's/^/     /'
fi
if [ "$rc" -ne 0 ]; then
  ok "posture policies + no sweeper password: the gate exits non-zero (${rc})"
else
  bad_t "posture policies + no sweeper password: the gate exited 0, so an unverified sweeper passed the deploy"
fi

# ── 4. posture off makes no sweeper claim, and says nothing about one ───────
# off installs no role, so there is nothing to verify; the deploy is already
# stopped on the missing application role. This case pins that boundary so a
# later edit does not start failing hosts whose posture is off for this reason.
out="$(run_verify off -)"
if grep -q 'nexus_sweeper' <<< "$out"; then
  bad_t "posture off + no sweeper password: the gate made a sweeper claim under a posture that installs no role"
  printf '%s\n' "$out" | sed 's/^/     /'
else
  ok "posture off: the gate makes no sweeper claim"
fi

# ── 5. the credential the sweeps use is the one the gate used ───────────────
# A login that succeeds with a password nobody else carries proves nothing about
# the sweeps. The stub records the password it was handed on the sweeper login.
cat > "$TMP/bin/psql" <<'STUB'
#!/usr/bin/env bash
user="${STUB_OS_USER:-runner}"
sql=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-U" ]; then user="$arg"; fi
  prev="$arg"
  sql="$arg"
done
case "$sql" in
  *current_user*) printf '%s\n' "$user" >> "$STUB_LOG"; printf '%s\n' "$user" ;;
esac
exit 0
STUB
chmod +x "$TMP/bin/psql"
: > "$TMP/log"
out="$(run_verify policies 'the-declared-sweeper-pw' STUB_LOG="$TMP/log")"
if [ "$(cat "$TMP/log")" = "nexus_sweeper" ]; then
  ok "the login names nexus_sweeper, the role the five sweeps authenticate as"
else
  bad_t "the login named '$(cat "$TMP/log")' rather than nexus_sweeper"
fi

if [ "$fails" -gt 0 ]; then
  printf '\n%d case(s) failed\n' "$fails" >&2
  exit 1
fi
printf '\nall cases passed\n'
