#!/usr/bin/env bash
#
# Negative controls for the Redis bounds.
#
# The gate in scripts/verify-tenant-isolation.sh asserts two things: an
# authenticated request answers while Redis is unavailable, and the queue keeps an
# unbounded blocking read. This script proves both assertions can fail.
#
#   case 1  strip the factory defaults (redis.ts) and the rate-limit store's
#           disabled offline queue (server.ts): the authenticated request must miss
#           its budget. Measured with both removed, it answers after 10,527 ms -
#           ioredis's own 10 s connectTimeout - so the budget assertion is what
#           catches it, not a hang.
#   case 2  strip the queue's commandTimeout opt-out: a queue client must then
#           carry the platform command deadline, which is what would kill a
#           blocking BRPOPLPUSH and stall a worker.
#
# USAGE
#   scripts/verify-redis-bounds-control.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"
REDIS_TS=packages/service-utils/src/redis.ts
SERVER_TS=packages/service-utils/src/server.ts
QUEUE_TS=packages/queue/src/index.ts
CLOSED_PORT=redis://127.0.0.1:6391

BAK="$(mktemp -d)"
for f in "$REDIS_TS" "$SERVER_TS" "$QUEUE_TS"; do cp "$f" "$BAK/$(echo "$f" | tr '/' '_')"; done
restore() {
  for f in "$REDIS_TS" "$SERVER_TS" "$QUEUE_TS"; do cp "$BAK/$(echo "$f" | tr '/' '_')" "$f"; done
  rm -rf "$BAK"
}
trap restore EXIT

python3 - "$REDIS_TS" "$SERVER_TS" "$QUEUE_TS" <<'PY'
import sys
redis_path, server_path, queue_path = sys.argv[1], sys.argv[2], sys.argv[3]

def patch(path, pairs):
    src = open(path).read()
    for old, new in pairs:
        if old not in src:
            sys.exit('control: expected %r in %s; the patch shape changed' % (old, path))
        src = src.replace(old, new, 1)
    open(path, 'w').write(src)

patch(redis_path, [
    ('maxRetriesPerRequest = DEFAULT_MAX_RETRIES_PER_REQUEST,', 'maxRetriesPerRequest,'),
    ('connectTimeout = DEFAULT_CONNECT_TIMEOUT_MS,', 'connectTimeout,'),
    ('commandTimeout = DEFAULT_COMMAND_TIMEOUT_MS,', 'commandTimeout,'),
])
patch(server_path, [
    ('createRedisClient({ enableOfflineQueue: false })', 'createRedisClient()'),
])
patch(queue_path, [
    ('      commandTimeout: 0,\n', ''),
])
PY

fail=0

printf '\n=== case 1: with the bounds removed, the authenticated request must miss its budget\n'
status=0
(cd packages/service-utils && REDIS_URL="$CLOSED_PORT" \
  $VITEST run src/__tests__/redis-unavailable.test.ts \
  -t 'does not hang behind the rate-limit store' 2>&1 | tail -8) || status=$?
if [ "$status" -eq 0 ]; then
  printf 'CONTROL 1 FAILED: the request answered inside its budget with the bounds removed.\n' >&2
  fail=1
else
  printf 'CONTROL 1 OK: the request missed its budget (exit %s).\n' "$status"
fi

printf '\n=== case 2: without the queue opt-out, the queue client must carry the command deadline\n'
status=0
(cd packages/queue && $VITEST run src/__tests__/redis-options.test.ts 2>&1 | tail -8) || status=$?
if [ "$status" -eq 0 ]; then
  printf 'CONTROL 2 FAILED: the queue client still had no command deadline with the opt-out removed.\n' >&2
  fail=1
else
  printf 'CONTROL 2 OK: the queue client inherited the command deadline (exit %s).\n' "$status"
fi

[ "$fail" -eq 0 ] || exit 1
printf '\nboth controls held.\n'
