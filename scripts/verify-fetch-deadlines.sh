#!/usr/bin/env bash
#
# Verify the two launch-path fetch deadlines.
#
#   packages/service-utils/src/verify-token.ts   the JWKS fetch behind token
#     verification, so behind every authenticated request.
#   services/auth-service/src/lib/comm-broadcast.ts   the comm-service broadcast on
#     the password-reset path, which sits in front of the local-outbox fallback.
#
# Both would otherwise wait for undici's 300 s default against a peer that accepts
# the connection and never answers. No database and no Redis are needed: each suite
# stands up its own local server, one that answers and one that never does.
#
# USAGE
#   scripts/verify-fetch-deadlines.sh
#   scripts/verify-fetch-deadlines-control.sh   # requires both suites to go red
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"

say() { printf '\n=== %s\n' "$*"; }

say "building the packages the suites import"
TSC="node ${ROOT}/node_modules/typescript/bin/tsc"
for pkg in shared-types service-utils; do
  if ! (cd "packages/$pkg" && $TSC -p tsconfig.json >/tmp/tsc-$pkg.log 2>&1); then
    printf 'typecheck failed in packages/%s:\n' "$pkg" >&2
    cat "/tmp/tsc-$pkg.log" >&2
    exit 1
  fi
done

say "the JWKS fetch rejects instead of waiting"
(cd packages/service-utils && $VITEST run src/__tests__/verify-token-deadline.test.ts)

say "the comm-service broadcast rejects instead of waiting"
(cd services/auth-service && $VITEST run src/__tests__/comm-broadcast-deadline.test.ts)

say "fetch deadline suites passed"
