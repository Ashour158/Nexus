#!/usr/bin/env bash
# Tests for A9 in scripts/check-tenant-binding.mjs: the many-write assertion.
#
# The point is not coverage. It is that the assertion is shown failing on the
# thing it exists to catch and passing on the two things that make a site safe,
# so it cannot quietly become a rule that prints green whatever the code does.
# Each case is the same tree with one line changed, and the real gate is run on
# it: real resolution, real register parsing, real exit code.
#
#   bash scripts/ci/__tests__/tenant-binding-a9.test.sh
#
# Exit codes: 0 all cases behaved, 1 at least one did not.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
GATE="$REPO/scripts/check-tenant-binding.mjs"
[ -f "$GATE" ] || { echo "FAIL: no check-tenant-binding.mjs at $GATE" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0

# A service that satisfies A1-A8, so the only thing a case can fail is A9. It
# needs a deploy manifest entry, because a service no manifest lists is out of
# the population and A9 would not measure it at all.
fixture() {
  local dir="$1"
  rm -rf "$dir"
  mkdir -p "$dir/scripts" "$dir/services/fixture-service/src" "$dir/services/fixture-service/prisma"

  cp "$GATE" "$dir/scripts/check-tenant-binding.mjs"
  cat > "$dir/scripts/tenant-binding-allowlist.json" <<'JSON'
{ "services": {}, "markers": { "baseline": 0 } }
JSON
  cat > "$dir/scripts/tenant-binding-many-writes.json" <<'JSON'
{ "sites": [] }
JSON
  cat > "$dir/docker-compose.fixture.yml" <<'YAML'
services:
  fixture-service:
    image: fixture
YAML
  echo '{"name":"fixture-service"}' > "$dir/services/fixture-service/package.json"
  printf 'datasource db { url = env("DATABASE_URL") provider = "postgresql" }\n' \
    > "$dir/services/fixture-service/prisma/schema.prisma"

  cat > "$dir/services/fixture-service/src/db.ts" <<'TS'
import { PrismaClient } from '@prisma/client';
import { createTenantScopedClient } from '@nexus/service-utils';

export const prisma = createTenantScopedClient(new PrismaClient());
TS

  cat > "$dir/services/fixture-service/src/index.ts" <<'TS'
import { enterTenantScope } from '@nexus/service-utils';
import { prisma } from './db.js';
import { safeWrite, unsafeWrite } from './writes.js';

export async function handle(id: string, tenantId: string) {
  enterTenantScope(tenantId);
  await safeWrite(prisma, id);
  await unsafeWrite(id);
}
TS
}

write_unsafe() {
  # $1 dir, $2 statement, $3 client declaration
  cat > "$1/services/fixture-service/src/writes.ts" <<TS
import { PrismaClient } from '@prisma/client';

$3

export async function safeWrite(prisma: any, id: string) {
  return prisma.ticket.updateMany({ where: { id } });
}

export async function unsafeWrite(id: string) {
  return $2;
}
TS
}

run_gate() {
  ( cd "$1" && node scripts/check-tenant-binding.mjs --check 2>&1 )
  echo "EXIT:$?"
}

expect() {
  local name="$1" want="$2" out="$3" needle="${4:-}"
  local got
  got="$(printf '%s' "$out" | grep -o 'EXIT:[0-9]*' | tail -1)"
  if [ "$got" != "EXIT:$want" ]; then
    echo "FAIL: $name: wanted exit $want, got $got"
    printf '%s\n' "$out" | tail -12 | sed 's/^/    /'
    fails=$((fails + 1))
    return
  fi
  if [ -n "$needle" ] && ! printf '%s' "$out" | grep -q -- "$needle"; then
    echo "FAIL: $name: output did not mention '$needle'"
    printf '%s\n' "$out" | tail -12 | sed 's/^/    /'
    fails=$((fails + 1))
    return
  fi
  echo "ok: $name"
}

D="$TMP/case"

# 1. A many-write through a client with no tenant bound and no tenant predicate.
fixture "$D"
write_unsafe "$D" 'ledgerClient.ticket.updateMany({ where: { id } })' 'const ledgerClient = new PrismaClient();'
out="$(run_gate "$D")"
expect "raw client, no tenant predicate fails" 1 "$out" "A9 services/fixture-service/src/writes.ts"
if printf '%s' "$out" | grep -q "safeWrite"; then
  echo "FAIL: the scoped-client site was reported as a violation"
  fails=$((fails + 1))
else
  echo "ok: the scoped-client site in the same file is not reported"
fi

# 2. The same site with the tenant named in the statement.
fixture "$D"
write_unsafe "$D" 'ledgerClient.ticket.updateMany({ where: { id, tenantId } })' 'const ledgerClient = new PrismaClient();'
out="$(run_gate "$D")"
expect "raw client with a tenant predicate passes" 0 "$out" "many-writes: 2 measured"

# 3. The same site through the scoped client.
fixture "$D"
write_unsafe "$D" 'ledgerClient.ticket.updateMany({ where: { id } })' 'const ledgerClient = createTenantScopedClient(new PrismaClient());'
out="$(run_gate "$D")"
expect "scoped client passes" 0 "$out" "many-writes: 2 measured"

# 4. The same failure, registered: it is carried, and the register is counted.
fixture "$D"
write_unsafe "$D" 'ledgerClient.ticket.updateMany({ where: { id } })' 'const ledgerClient = new PrismaClient();'
cat > "$D/scripts/tenant-binding-many-writes.json" <<'JSON'
{
  "sites": [
    {
      "file": "services/fixture-service/src/writes.ts",
      "site": "ticket.updateMany",
      "occurrence": 1,
      "reason": "Carried in this fixture to prove that a registered site is counted rather than failed.",
      "owner": "fixture",
      "added": "2026-12-16",
      "added_in": "0000000"
    }
  ]
}
JSON
out="$(run_gate "$D")"
expect "a registered site passes and is counted" 0 "$out" "1 registered, 0 failing"

# 5. The register may only shrink: the site is fixed, the entry stays.
fixture "$D"
write_unsafe "$D" 'ledgerClient.ticket.updateMany({ where: { id, tenantId } })' 'const ledgerClient = new PrismaClient();'
cat > "$D/scripts/tenant-binding-many-writes.json" <<'JSON'
{
  "sites": [
    {
      "file": "services/fixture-service/src/writes.ts",
      "site": "ticket.updateMany",
      "occurrence": 1,
      "reason": "This entry outlives the site it names, which is what case 5 is here to catch.",
      "owner": "fixture",
      "added": "2026-12-16",
      "added_in": "0000000"
    }
  ]
}
JSON
out="$(run_gate "$D")"
expect "an entry whose site is fixed fails the gate" 1 "$out" "no longer an offender"

# 6. A10: an array-form $transaction on the scoped client is refused, and the
#    callback form on the same client passes.
fixture "$D"
cat > "$D/services/fixture-service/src/writes.ts" <<'TS'
export async function batched(prisma: any, id: string) {
  return prisma.$transaction([
    prisma.ticket.updateMany({ where: { id }, data: { status: 'OPEN' } }),
    prisma.ticket.updateMany({ where: { id }, data: { status: 'CLOSED' } }),
  ]);
}
TS
cat > "$D/services/fixture-service/src/index.ts" <<'TS'
import { enterTenantScope } from '@nexus/service-utils';
import { prisma } from './db.js';
import { batched } from './writes.js';

export async function handle(id: string, tenantId: string) {
  enterTenantScope(tenantId);
  await batched(prisma, id);
}
TS
out="$(run_gate "$D")"
expect "array-form transaction on the scoped client fails" 1 "$out" "A10 services/fixture-service/src/writes.ts"

fixture "$D"
cat > "$D/services/fixture-service/src/writes.ts" <<'TS'
export async function batched(prisma: any, id: string) {
  return prisma.$transaction(async (tx) => {
    await tx.ticket.updateMany({ where: { id }, data: { status: 'OPEN' } });
    await tx.ticket.updateMany({ where: { id }, data: { status: 'CLOSED' } });
  });
}
TS
cat > "$D/services/fixture-service/src/index.ts" <<'TS'
import { enterTenantScope } from '@nexus/service-utils';
import { prisma } from './db.js';
import { batched } from './writes.js';

export async function handle(id: string, tenantId: string) {
  enterTenantScope(tenantId);
  await batched(prisma, id);
}
TS
out="$(run_gate "$D")"
expect "callback-form transaction on the scoped client passes" 0 "$out" "0 on the scoped client"

echo
if [ "$fails" -eq 0 ]; then echo "all cases behaved"; exit 0; fi
echo "$fails case(s) did not behave"
exit 1
