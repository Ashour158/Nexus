#!/usr/bin/env bash
# Seven-case harness for scripts/prod/tenant-smoke.sh.
#
# WHY THIS EXISTS
# The smoke test is what tells a deploy whether the release works and whether the
# configuration it ships has database-level isolation. A smoke test that cannot
# fail is worse than no smoke test: it reports green because it never really ran.
# This harness proves the smoke test fails correctly in each way it is supposed
# to, and passes only when it should, against a stub stack and a stub docker —
# no real host, no database, no network.
#
#   scripts/prod/testdata/tenant-smoke-harness.sh             # run every case
#   scripts/prod/testdata/tenant-smoke-harness.sh --verbose   # also show each run
#   scripts/prod/testdata/tenant-smoke-harness.sh --keep      # keep the work dir
#
# Needs bash, python3 and curl. Exits non-zero if any case does not behave as
# stated below, so it can gate a change to the smoke test.
#
# The cases, and what each one is protecting:
#   1  first run on an empty stack        creates the fixtures once, both claims proven
#   2  second run on the same stack       signs in and reuses them; nothing is created
#                                         (the counters must be identical — a release
#                                         that leaks two fake tenants per run is the
#                                         failure this case exists to catch)
#   3  cross-tenant leak                  claim 2 fails, claim 1 still holds
#   4  RLS present in the catalog         claim 2 is REFUTED, not reinterpreted
#   5  API unreachable                    both claims fail, and claim 1 is not
#                                         reported as proven (the subshell trap)
#   6  ambiguous fixture lookup           fails loudly, creates nothing
#   7  fixture credential does not match  fails with the credential message
#   8  no credential configured           stops before calling anything
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SMOKE="$(cd "$HERE/.." && pwd)/tenant-smoke.sh"
STUB="$HERE/stub-stack.py"
VERBOSE=0
KEEP=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --verbose|-v) VERBOSE=1; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,33p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'unknown argument: %s (try --help)\n' "$1" >&2; exit 2 ;;
  esac
done

[ -f "$SMOKE" ] || { printf 'cannot find the smoke test at %s\n' "$SMOKE" >&2; exit 2; }
command -v python3 >/dev/null || { printf 'python3 is required\n' >&2; exit 2; }
command -v curl >/dev/null || { printf 'curl is required\n' >&2; exit 2; }

WORK="$(mktemp -d)"
if [ "$KEEP" -eq 1 ]; then
  printf 'work dir: %s\n' "$WORK"
else
  trap 'rm -rf "$WORK"' EXIT
fi

ENV_FILE="$WORK/prod.env"
cat >"$ENV_FILE" <<ENV
DOMAIN=CHANGE_ME
POSTGRES_USER=nexus
POSTGRES_PASSWORD=pw
NEXUS_PG_HOST_PORT=5432
NEXUS_SMOKE_PASSWORD=fixture-pass-1234
ENV
NO_PW_ENV="$WORK/no-password.env"
grep -v '^NEXUS_SMOKE_PASSWORD=' "$ENV_FILE" >"$NO_PW_ENV"

CASE_FAILS=0
CASE_NAME=""
OUT=""
RC=0
PIDS=""

cleanup_stubs() {
  local p
  for p in $PIDS; do kill "$p" 2>/dev/null; done
  PIDS=""
}

free_port() {
  python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
}

start_stub() {
  local port="$1"; shift
  env "$@" python3 "$STUB" "$port" >"$WORK/stub-$port.log" 2>&1 &
  PIDS="$PIDS $!"
  local i
  for i in $(seq 1 50); do
    if curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$port/_stats"; then return 0; fi
    sleep 0.1
  done
  printf 'stub stack did not come up on port %s\n' "$port" >&2
  return 1
}

stats() { curl -s --max-time 2 "http://127.0.0.1:$1/_stats"; }

run_smoke() {
  local port="$1" env_file="$2"; shift 2
  OUT="$WORK/out-$(printf '%s' "$CASE_NAME" | tr ' .' '__').txt"
  ( env PATH="$HERE/bin:$PATH" "$@" bash "$SMOKE" \
      --edge-url "http://127.0.0.1:$port" --env-file "$env_file" ) >"$OUT" 2>&1
  RC=$?
  [ "$VERBOSE" -eq 1 ] && { printf '\n--- output (%s) ---\n' "$(basename "$OUT")"; sed 's/^/    /' "$OUT"; }
  return 0
}

case_start() { CASE_NAME="$1"; CASE_BAD=0; printf '%-46s' "$CASE_NAME"; }
# case_end [keep] — "keep" leaves the stub running, for a case that needs the
# same stack across two runs.
case_end() {
  [ "${1:-}" = "keep" ] || cleanup_stubs
  if [ "$CASE_BAD" -eq 0 ]; then printf 'PASS\n'; else printf 'FAIL\n'; CASE_FAILS=$((CASE_FAILS + 1)); fi
}
fail_case() { CASE_BAD=$((CASE_BAD + 1)); printf '\n    ! %s' "$1"; }

expect_rc() { [ "$RC" -eq "$1" ] || fail_case "exit code was $RC, expected $1"; }
expect_in() { grep -qF -- "$1" "$OUT" || fail_case "output did not contain: $1"; }
expect_not_in() { grep -qF -- "$1" "$OUT" && fail_case "output should not contain: $1"; return 0; }
expect_count() {
  local want="$1" text="$2" got
  got="$(grep -cF -- "$text" "$OUT")"
  [ "$got" -eq "$want" ] || fail_case "expected $want occurrence(s) of '$text', saw $got"
}

# ── 1 and 2: create once, then reuse, and prove nothing new is created ──────
P="$(free_port)"
if start_stub "$P"; then
  case_start "1. first run creates the fixtures once"
  run_smoke "$P" "$ENV_FILE"
  expect_rc 0
  expect_count 2 "created fixture workspace"
  expect_in "CLAIM 1 HOLDS"
  expect_in "CLAIM 2 HOLDS"
  S1="$(stats "$P")"
  case_end keep

  case_start "2. second run reuses them and creates nothing"
  run_smoke "$P" "$ENV_FILE"
  expect_rc 0
  expect_count 2 "signed in to existing fixture workspace"
  expect_in "reused the existing fixture account"
  expect_in "reused the existing fixture contact"
  expect_not_in "created fixture workspace"
  expect_in "CLAIM 1 HOLDS"
  S2="$(stats "$P")"
  [ "$S1" = "$S2" ] || fail_case "stack counters changed between runs: $S1 -> $S2"
  case_end
else
  printf '%-46sFAIL\n    ! stub stack failed to start\n' "1. first run creates the fixtures once"
  printf '%-46sFAIL\n    ! stub stack failed to start\n' "2. second run reuses them and creates nothing"
  CASE_FAILS=$((CASE_FAILS + 2))
fi
cleanup_stubs

# ── 3: a cross-tenant leak must fail claim 2 and leave claim 1 standing ─────
P="$(free_port)"
case_start "3. cross-tenant leak fails claim 2 only"
if start_stub "$P" LEAK=1; then
  run_smoke "$P" "$ENV_FILE"
  expect_rc 1
  expect_in "CROSS-TENANT LEAK"
  expect_in "CLAIM 1 HOLDS"
  expect_not_in "CLAIM 2 HOLDS"
  expect_in "claim 2  no database-level tenant isolation:        NOT proven"
fi
case_end

# ── 4: RLS present means claim 2 is refuted, not reinterpreted ──────────────
P="$(free_port)"
case_start "4. RLS present refutes claim 2"
if start_stub "$P"; then
  run_smoke "$P" "$ENV_FILE" STUB_RLS_TABLES=5
  expect_rc 1
  expect_in "CLAIM 2 REFUTED"
  expect_not_in "CLAIM 2 HOLDS"
  expect_in "CLAIM 1 HOLDS"
fi
case_end

# ── 5: an unreachable API fails both claims, and claim 1 is not "proven" ────
P="$(free_port)"
case_start "5. unreachable API fails both claims"
run_smoke "$P" "$ENV_FILE"
expect_rc 1
expect_in "CLAIM 1 FAILS"
expect_in "claim 1  product works in the shipped configuration: NOT proven"
expect_not_in "CLAIM 1 HOLDS"
case_end

# ── 6: an ambiguous fixture lookup must fail instead of creating a third ────
P="$(free_port)"
case_start "6. ambiguous fixture lookup creates nothing"
if start_stub "$P" AMBIG=1; then
  run_smoke "$P" "$ENV_FILE"          # first run registers the fixtures
  BEFORE="$(stats "$P")"
  run_smoke "$P" "$ENV_FILE"          # second run sees two workspaces per fixture email
  expect_rc 1
  expect_in "AMBIGUOUS"
  expect_in "refusing to guess or create a third"
  AFTER="$(stats "$P")"
  [ "$BEFORE" = "$AFTER" ] || fail_case "the ambiguous run created rows: $BEFORE -> $AFTER"
fi
case_end

# ── 7: a fixture whose credential no longer matches must say so ─────────────
P="$(free_port)"
case_start "7. wrong fixture credential is reported"
if start_stub "$P"; then
  run_smoke "$P" "$ENV_FILE"
  WRONG="$WORK/wrong.env"
  sed 's/^NEXUS_SMOKE_PASSWORD=.*/NEXUS_SMOKE_PASSWORD=not-the-same/' "$ENV_FILE" >"$WRONG"
  run_smoke "$P" "$WRONG"
  expect_rc 1
  expect_in "does not match it"
  expect_in "CLAIM 1 FAILS"
fi
case_end

# ── 8: no credential at all stops before calling anything ──────────────────
P="$(free_port)"
case_start "8. no credential stops before any call"
run_smoke "$P" "$NO_PW_ENV"
[ "$RC" -ne 0 ] || fail_case "exited 0 without a credential"
expect_in "no fixture credential"
expect_not_in "tenant smoke test against"
case_end

printf '\n'
if [ "$CASE_FAILS" -gt 0 ]; then
  printf '%s case(s) failed: the smoke test does not behave as documented.\n' "$CASE_FAILS" >&2
  exit 1
fi
printf 'all 8 cases pass: the smoke test passes when it should and fails correctly when it should.\n'
exit 0
