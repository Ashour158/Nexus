#!/usr/bin/env bash
#
# Negative control for the two fetch deadlines.
#
# Removes the `signal: AbortSignal.timeout(...)` from both call sites and requires
# both suites to go red: without a deadline the request waits for undici's 300 s
# default, so the "rejects instead of waiting" case never settles and the test
# times out. If the suites still pass with the deadlines removed, they are not
# testing the deadlines.
#
# USAGE
#   scripts/verify-fetch-deadlines-control.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"
VERIFY_TS=packages/service-utils/src/verify-token.ts
COMM_TS=services/auth-service/src/lib/comm-broadcast.ts

BAK="$(mktemp -d)"
cp "$VERIFY_TS" "$BAK/verify-token.ts"
cp "$COMM_TS" "$BAK/comm-broadcast.ts"
restore() {
  cp "$BAK/verify-token.ts" "$VERIFY_TS"
  cp "$BAK/comm-broadcast.ts" "$COMM_TS"
  rm -rf "$BAK"
}
trap restore EXIT

python3 - "$VERIFY_TS" "$COMM_TS" <<'PY'
import sys
verify_path, comm_path = sys.argv[1], sys.argv[2]

def strip(path, needle, replacement):
    src = open(path).read()
    if needle not in src:
        sys.exit('control: expected %r in %s; the patch shape changed' % (needle, path))
    open(path, 'w').write(src.replace(needle, replacement, 1))

strip(verify_path, ', { signal: AbortSignal.timeout(timeoutMs) }', '')
strip(comm_path, '    signal: AbortSignal.timeout(opts.timeoutMs ?? EMAIL_BROADCAST_TIMEOUT_MS),\n', '')
PY

fail=0

printf '\n=== the JWKS fetch with the deadline removed must go red\n'
status=0
(cd packages/service-utils && $VITEST run src/__tests__/verify-token-deadline.test.ts 2>&1 | tail -8) || status=$?
if [ "$status" -eq 0 ]; then
  printf 'CONTROL FAILED: the JWKS suite passed without a deadline.\n' >&2
  fail=1
else
  printf 'CONTROL OK: the JWKS suite failed without a deadline (exit %s).\n' "$status"
fi

printf '\n=== the comm broadcast with the deadline removed must go red\n'
status=0
(cd services/auth-service && $VITEST run src/__tests__/comm-broadcast-deadline.test.ts 2>&1 | tail -8) || status=$?
if [ "$status" -eq 0 ]; then
  printf 'CONTROL FAILED: the comm-broadcast suite passed without a deadline.\n' >&2
  fail=1
else
  printf 'CONTROL OK: the comm-broadcast suite failed without a deadline (exit %s).\n' "$status"
fi

[ "$fail" -eq 0 ] || exit 1
printf '\nboth controls held.\n'
