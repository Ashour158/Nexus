#!/usr/bin/env bash
#
# Verify crm-service under RLS: the contact boundary on the authenticated
# routes, and the public deal-room link that has no tenant at all.
#
# USAGE
#   NEXUS_VERIFY_ADMIN_DATABASE_URL=postgresql://user:pass@host:5432/postgres \
#     scripts/verify-crm-isolation.sh
#
#   NEXUS_VERIFY_ADMIN_DATABASE_URL=... NEXUS_VERIFY_DROP_CHILD_POLICIES=1 \
#     scripts/verify-crm-isolation.sh          # the negative control
#
# THE NEGATIVE CONTROL
#   A green suite with the child-table policies installed does not show that the
#   policies are what makes it green. NEXUS_VERIFY_DROP_CHILD_POLICIES=1 installs
#   everything exactly as a normal run does, then drops the four policies the
#   child-table slice adds, then runs the same suite and REQUIRES it to fail. A
#   pass in that mode is the failure: it means the suite does not test the
#   policies. The database is recreated at the start of every run, so there is
#   nothing to restore afterwards - the next normal run is the restored state.
#
# The admin URL needs CREATE DATABASE and CREATE ROLE. Nothing here touches an
# application database: it creates nexus_verify_isolation_crm and leaves it for
# inspection.
#
# WHY migrate deploy
#   The schema is built the way a deploy builds it: `prisma migrate deploy` runs
#   services/crm-service/prisma/migrations in order, so a migration that cannot
#   replay from empty fails here instead of in a deploy, and the migrations under
#   test are the ones that ship.
#
#   This script used to build from the datamodel with `prisma db push` and then
#   apply the crm policy migrations by hand, because the chain could not replay:
#   00000000000000_init created all 57 tables and four later migrations re-created
#   nine of them, so `migrate deploy` stopped at 20260428120000 with
#   "relation \"DealStakeholder\" already exists". The chain was fixed on main in
#   91a8609, so that workaround is gone. Two ways of getting the schema and its
#   RLS policies into a test database is how a second recycle bin starts: the
#   suite could stay green while the migrations a deploy runs were broken.
#
# WHAT IS REAL HERE
#   Postgres, the platform policies, the crm schema, Prisma, the routes and their
#   wiring, a signed JWT per tenant, and the non-owner role the deploy uses.
#
# KNOWN COST
#   The contact boundary case takes about 14 seconds of the run, because
#   buildReadAccessContext makes an outbound call that has nothing to talk to in
#   the harness and waits for it. Deliberately not stubbed: the point of driving
#   the real route is that the real path runs. If this suite ever gets faster by
#   stubbing that call, the stubbing is the regression.
#
set -euo pipefail

ADMIN_URL="${NEXUS_VERIFY_ADMIN_DATABASE_URL:-postgresql://postgres@127.0.0.1:5432/postgres}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PRISMA="node ${ROOT}/node_modules/.pnpm/prisma@5.22.0/node_modules/prisma/build/index.js"
VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"
TSC="node ${ROOT}/node_modules/typescript/bin/tsc"
CONTROL="${NEXUS_VERIFY_DROP_CHILD_POLICIES:-0}"
DB=nexus_verify_isolation_crm
APP_ROLE=nexus_isolation_probe
APP_PASSWORD=probe-password

say() { printf '\n=== %s\n' "$*"; }

say "checking the admin connection"
psql "$ADMIN_URL" -tAc 'SELECT version();' >/dev/null

say "recreating ${DB}"
psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${DB}\" WITH (FORCE);" >/dev/null
psql "$ADMIN_URL" -c "CREATE DATABASE \"${DB}\";" >/dev/null

DB_URL="${ADMIN_URL%/*}/${DB}"
APP_URL="$(printf '%s' "$ADMIN_URL" | sed -E "s#^(postgres(ql)?://)[^@/]+@#\\1${APP_ROLE}:${APP_PASSWORD}@#")"
APP_URL="${APP_URL%/*}/${DB}"

say "building the crm schema with migrate deploy (the chain replays as of 91a8609)"
CRM_DATABASE_URL="$DB_URL" $PRISMA migrate deploy \
  --schema services/crm-service/prisma/schema.prisma >/dev/null

say "installing the platform policies"
# The session functions first: the isolation migration asserts they exist rather than
# creating them, because it refuses to run on an empty schema. Same file and order as
# apply-rls.sh.
psql "$DB_URL" -q -v ON_ERROR_STOP=1 \
  -f infrastructure/postgres/migrations/20261210110000_tenant_functions.sql >/dev/null
psql "$DB_URL" -q -v ON_ERROR_STOP=1 \
  -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null
# The crm policy migrations are in the chain - 20261211140000_deal_room_public_slug
# and 20261211170000_child_tables_inherit_tenant - so migrate deploy above applied
# them. Applying them again here would be the second way in that this patch removes.

if [ "$CONTROL" = "1" ]; then
  say "CONTROL: dropping the four child-table policies the slice adds"
  # By name, so a renamed policy fails this control loudly instead of silently
  # leaving the thing it was supposed to remove in place.
  psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
DROP POLICY IF EXISTS tenant_isolation_via_parent ON "ContactAddress";
DROP POLICY IF EXISTS tenant_isolation_via_parent ON "ContactEmail";
DROP POLICY IF EXISTS tenant_isolation_via_parent ON "EmailMessage";
DROP POLICY IF EXISTS tenant_isolation_via_parent ON "DuplicateRecord";
SQL
fi

say "creating the non-owner role and granting it"
psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
  END IF;
END \$\$;
GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
SQL

say "generating the Prisma client the suite imports"
CRM_DATABASE_URL="$DB_URL" $PRISMA generate \
  --schema services/crm-service/prisma/schema.prisma >/dev/null 2>&1 || true
[ -d node_modules/.prisma/crm-client ] || {
  printf 'no Prisma client at node_modules/.prisma/crm-client; run pnpm install && pnpm db:generate\n' >&2
  exit 1
}

say "checking this is a tree whose packages were not already built"
# A run on a warm tree proves the policies but cannot prove the build, and the
# difference matters: a shared harness that silently reused another tree's dist
# made every proof of it look like it had checked something it had not. Fail
# loudly instead, and let a deliberate policies-only run opt in.
warm=0
for pkg in shared-types service-utils kafka validation domain-core; do
  [ -d "packages/$pkg/dist" ] && warm=1
done
if [ "$warm" = "1" ]; then
  if [ "${NEXUS_VERIFY_ALLOW_WARM_TREE:-0}" != "1" ]; then
    printf 'error: packages/*/dist already exists, so this run cannot prove a from-scratch build.\n' >&2
    printf '       run this on a clean checkout, or set NEXUS_VERIFY_ALLOW_WARM_TREE=1 to verify policies only.\n' >&2
    exit 1
  fi
  printf 'warning: packages were already built; this run proves the policies, not the build\n' >&2
fi

say "building the packages the suite imports"
# Order matters: kafka imports @nexus/service-utils/request-context, so the
# helper package has to be built before it. The loop reports the compiler's own
# output on failure instead of swallowing it - a silent typecheck failure here
# reads as a hung suite two steps later.
for pkg in shared-types security cache service-utils kafka queue outbox validation domain-core audit; do
  if ! (cd "packages/$pkg" && $TSC -p tsconfig.json >/tmp/tsc-$pkg.log 2>&1); then
    printf 'typecheck failed in packages/%s:\n' "$pkg" >&2
    cat "/tmp/tsc-$pkg.log" >&2
    exit 1
  fi
done

say "database: contacts on the authenticated routes, and the public deal room"
export CRM_TEST_ISOLATION_DATABASE_URL="$DB_URL"
export CRM_TEST_ISOLATION_APP_DATABASE_URL="$APP_URL"
suite_out=/tmp/crm-isolation-suite.out
set +e
(cd services/crm-service && $VITEST run src/__tests__/tenant-isolation.test.ts) >"$suite_out" 2>&1
suite_status=$?
set -e
grep -vE 'ioredis|^\s+at ' "$suite_out" | tail -30

if [ "$CONTROL" = "1" ]; then
  if [ "$suite_status" -eq 0 ]; then
    printf '\nCONTROL FAILED: the suite passed with the four child-table policies dropped.\n' >&2
    printf 'That means it does not test them, and a green run in the normal mode proves nothing.\n' >&2
    exit 1
  fi
  printf '\nCONTROL OK: the suite failed with the four policies dropped, as it must.\n'
  printf 'The failures it reported:\n'
  grep -E 'FAIL |AssertionError|×' "$suite_out" | head -12
  exit 0
fi

[ "$suite_status" -eq 0 ] || {
  printf '\ncrm isolation suite failed (exit %s)\n' "$suite_status" >&2
  exit "$suite_status"
}

say "crm isolation suite passed"

# The verdict this run supports, in the gate's own output rather than only in a PR
# body. One sentence per service, and it is the client sentence: that is the layer
# that would stop a request in production. The policy evidence is a separate claim
# and it is named, not merged into this one.
#
# This script is where the crm verdict belongs, because since #81 the crm suite has
# its own harness and scripts/verify-tenant-isolation.sh does not run it. A crm
# number quoted from the main gate is a number nobody measured there.
say "verdict for crm-service"
cat <<'VERDICT'
crm-service: its tenant-scoped client refuses cross-tenant by-id reads and writes,
on its HTTP routes and in its consumers. The routes are proven one at a time, with a
control that fails when the route is not registered. The consumers get the same
client, and the consumer case asks for another tenant's rows by id and gets none -
so there the policy is what refuses, not the where clause.

That sentence is about the client, and it is not a claim about the policy. Measured:
with ROW LEVEL SECURITY disabled on Account, Contact, Deal, Lead, Activity and Note,
all sixteen per-route cases in this suite still passed. The policy's own refusal is
proven elsewhere in the same suite, by THE GUARD and by the no-tenant-bound controls,
which talk to the app role directly instead of through a route. Do not read this
verdict as "RLS enforces this".
VERDICT
