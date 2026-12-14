#!/usr/bin/env bash
#
# Verify tenant isolation: the plumbing that binds each query to a tenant, and
# the proof that tenant A cannot read or write tenant B's row.
#
# USAGE
#   NEXUS_VERIFY_ADMIN_DATABASE_URL=postgresql://user:pass@host:5432/postgres \
#     scripts/verify-tenant-isolation.sh
#
# The admin URL needs CREATE DATABASE and CREATE ROLE. Nothing here touches an
# application database: it creates nexus_verify_isolation and a login role
# nexus_isolation_probe, and leaves both for inspection.
#
set -euo pipefail

ADMIN_URL="${NEXUS_VERIFY_ADMIN_DATABASE_URL:-postgresql://postgres@127.0.0.1:5432/postgres}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PRISMA="node ${ROOT}/node_modules/.pnpm/prisma@5.22.0/node_modules/prisma/build/index.js"
VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"
TSC="node ${ROOT}/node_modules/typescript/bin/tsc"
DB=nexus_verify_isolation
# The role the policies name. The isolation migration binds every policy TO
# nexus_app, so a probe running as any other role matches no policy at all: with
# RLS enabled and no applicable policy, Postgres denies every row, and the owning
# tenant cannot read its own record. The harness therefore uses production's role
# name rather than its own, which is the same rule as the migration order - the
# test database is assembled the way production assembles it.
APP_ROLE=nexus_app
APP_PASSWORD=probe-password

say() { printf '\n=== %s\n' "$*"; }

# A schema deploy's exit code says the command succeeded, not that the database has
# the schema it was supposed to create. A deploy that connects to the right database
# and writes nothing, or writes half of it and dies, can exit 0, and the first symptom
# is the suite failing later for a reason that looks unrelated to the deploy.
#
# So each deploy below is followed by a check of the tables that service's datamodel
# declares, by name. A count would not do: "not zero" passes a deploy that created one
# table and stopped, which is the shape this is here to catch. The expected lists are
# the model names from each schema.prisma, which Prisma maps to table names unchanged.
#
# This is not a repair for a swallowed failure. The script runs under set -euo pipefail
# and redirects only stdout, so a deploy that fails loudly already aborts here with
# Prisma's own error on stderr. This catches the deploy that does not fail at all.
TICKET_TABLES="Ticket TicketComment TicketEvent SlaPolicy Entitlement SupportQueue RoutingRule CsatSurvey TicketArticle TicketCounter OutboxMessage"
AUTH_TABLES="Tenant User Invitation GdprErasureRequest SsoConfiguration PasswordReset Role UserRole Session MfaConfiguration ApiKey IpRestriction AuditLog OutboxMessage UserProfile Company Department Level"
# crm declares 57 models. The core nine are checked here because they are the ones
# the isolation suite reads and writes; the rest are covered by the suite's own
# guard, which walks every model and requires each to carry a tenant policy.
#
# Invoice used to be on this list and is not a crm table: no crm datamodel or
# migration has ever created one (Invoice lives in finance-service), so the check
# failed on a table the service does not own rather than on anything missing.
CRM_TABLES="Account Contact Deal Lead Activity Note Pipeline Stage Quote"

require_tables() {
  local url="$1" label="$2" want="$3" have t n=0 missing="" total=0
  have=$(psql "$url" -tAc "SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
  for t in $want; do
    total=$((total + 1))
    if printf '%s\n' "$have" | grep -qx -- "$t"; then
      n=$((n + 1))
    else
      missing="$missing $t"
    fi
  done
  if [ -n "$missing" ]; then
    printf 'FAIL: %s: %d of %d expected tables missing from %s:%s\n' \
      "$label" "$((total - n))" "$total" "$url" "$missing" >&2
    exit 1
  fi
  printf 'ok: %s: all %d expected tables present\n' "$label" "$total"
}

say "checking the admin connection"
psql "$ADMIN_URL" -tAc 'SELECT version();' >/dev/null

say "recreating ${DB}"
psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${DB}\" WITH (FORCE);" >/dev/null
psql "$ADMIN_URL" -c "CREATE DATABASE \"${DB}\";" >/dev/null

DB_URL="${ADMIN_URL%/*}/${DB}"
# Same host and port, application role credentials.
APP_URL="$(printf '%s' "$ADMIN_URL" | sed -E "s#^(postgres(ql)?://)[^@/]+@#\\1${APP_ROLE}:${APP_PASSWORD}@#")"
APP_URL="${APP_URL%/*}/${DB}"

AUTH_DB=nexus_verify_isolation_auth
say "recreating ${AUTH_DB} for the auth lookups"
psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${AUTH_DB}\" WITH (FORCE);" >/dev/null
psql "$ADMIN_URL" -c "CREATE DATABASE \"${AUTH_DB}\";" >/dev/null
AUTH_DB_URL="${ADMIN_URL%/*}/${AUTH_DB}"
AUTH_APP_URL="$(printf '%s' "$APP_URL" | sed -E 's#/[^/]+$##')/${AUTH_DB}"

# The application role is created BEFORE the policies that name it. The isolation
# migration binds every tenant_isolation policy TO ${APP_ROLE} (it used to leave
# them on PUBLIC), so a database that has never seen a deploy fails at
# 'role does not exist' unless the role is there first. That is production's order
# too: scripts/db/apply-rls.sh installs INSTALL_ROLE before INSTALL_COMMON.
psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
  END IF;
END \$\$;
SQL

say "loading the ticket schema into ${DB} and installing the platform policies"
TICKET_DATABASE_URL="$DB_URL" $PRISMA migrate deploy --schema services/ticket-service/prisma/schema.prisma >/dev/null
require_tables "$DB_URL" "ticket schema" "$TICKET_TABLES"
# The session functions first: the isolation migration asserts they exist rather
# than creating them, because it refuses to run on a schema with no tables and so
# can never be the thing that provides them. Same file and same order as
# apply-rls.sh and migrate-all.sh.
psql "$DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210110000_tenant_functions.sql >/dev/null
psql "$DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null
# The removal migration follows immediately, because the line above installs the
# cross-tenant disjunct into every policy it creates and this one takes it out.
# A gate that stopped after the install would assert the shape this repository no
# longer ships.
psql "$DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261211180000_remove_cross_tenant_escape_hatch.sql >/dev/null
# The role exists by now (created above, before the policies that name it); the
# grants follow the tables they cover.
psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
-- Tables the suite creates after this point (TenantProbe and friends) get the same
-- privileges the deployed role has on every table it was granted at deploy time.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE};
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE};
SQL

say "loading the auth schema into ${AUTH_DB} and installing the platform policies"
# `migrate deploy` since 20260428210000_create_sso_config was made idempotent:
# the chain now applies from empty, which is also what the harness proves.
AUTH_DATABASE_URL="$AUTH_DB_URL" $PRISMA migrate deploy --schema services/auth-service/prisma/schema.prisma >/dev/null
require_tables "$AUTH_DB_URL" "auth schema" "$AUTH_TABLES"
# The session functions first: the isolation migration asserts they exist rather
# than creating them, because it refuses to run on a schema with no tables and so
# can never be the thing that provides them. Same file and same order as
# apply-rls.sh and migrate-all.sh.
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210110000_tenant_functions.sql >/dev/null
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null
# The removal migration follows immediately, because the line above installs the
# cross-tenant disjunct into every policy it creates and this one takes it out.
# A gate that stopped after the install would assert the shape this repository no
# longer ships.
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261211180000_remove_cross_tenant_escape_hatch.sql >/dev/null
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
SQL
# The suite connects as the non-owner role the deploy uses. Policies apply to it;
# they would not apply to the owner.

# A SECURITY DEFINER function revoked from PUBLIC is callable only by a role the
# creating migration granted it to. That migration cannot grant it to this probe
# role: the role does not exist when the migration runs here, and it holds no
# SELECT on "Ticket" at that moment either, so both branches of the migration's
# grant loop find nothing to grant. The grant has to happen where the role exists
# - on a host that is 20261210120200_app_role.sql, and here it is this block.
# Without it the sweep's guard dies with
# 42501 permission denied for function nexus_active_tenants, which is how this
# gate failed in CI while the same suite was green locally.
psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF to_regprocedure('public.nexus_active_tenants(text)') IS NOT NULL THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.nexus_active_tenants(text) TO %I', '${APP_ROLE}');
  END IF;
END \$\$;
SQL

say "generating the Prisma client the suite imports"
$PRISMA generate --schema services/ticket-service/prisma/schema.prisma >/dev/null 2>&1 || true
AUTH_DATABASE_URL="postgresql://unused@127.0.0.1:1/unused" $PRISMA generate --schema services/auth-service/prisma/schema.prisma >/dev/null 2>&1 || true
[ -d node_modules/.prisma/ticket-client ] || {
  printf 'no Prisma client at node_modules/.prisma/ticket-client; run pnpm install && pnpm db:generate\n' >&2
  exit 1
}

say "building the packages the suite imports"
# Order matters: kafka imports @nexus/service-utils/request-context, so the
# helper package has to be built before it. The loop reports the compiler's own
# output on failure instead of swallowing it - a silent typecheck failure here
# reads as a hung suite two steps later.
for pkg in shared-types security cache service-utils kafka queue outbox validation domain-core; do
  if ! (cd "packages/$pkg" && $TSC -p tsconfig.json >/tmp/tsc-$pkg.log 2>&1); then
    printf 'typecheck failed in packages/%s:\n' "$pkg" >&2
    cat "/tmp/tsc-$pkg.log" >&2
    exit 1
  fi
done

CRM_DB=nexus_verify_isolation_crm
say "recreating ${CRM_DB} for the crm routes"
psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${CRM_DB}\" WITH (FORCE);" >/dev/null
psql "$ADMIN_URL" -c "CREATE DATABASE \"${CRM_DB}\";" >/dev/null
CRM_DB_URL="${ADMIN_URL%/*}/${CRM_DB}"
CRM_APP_URL="$(printf '%s' "$APP_URL" | sed -E 's#/[^/]+$##')/${CRM_DB}"
CRM_DATABASE_URL="$CRM_DB_URL" $PRISMA migrate deploy --schema services/crm-service/prisma/schema.prisma >/dev/null
require_tables "$CRM_DB_URL" "crm schema" "$CRM_TABLES"
# The session functions first: the isolation migration asserts they exist rather
# than creating them, because it refuses to run on a schema with no tables and so
# can never be the thing that provides them. Same file and same order as
# apply-rls.sh and migrate-all.sh.
psql "$CRM_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210110000_tenant_functions.sql >/dev/null
psql "$CRM_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null
psql "$CRM_DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
SQL

QUOTES_DB=nexus_verify_isolation_quotes
say "recreating ${QUOTES_DB} for the quote-expiry binding gate"
psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${QUOTES_DB}\" WITH (FORCE);" >/dev/null
psql "$ADMIN_URL" -c "CREATE DATABASE \"${QUOTES_DB}\";" >/dev/null
QUOTES_DB_URL="${ADMIN_URL%/*}/${QUOTES_DB}"
QUOTES_APP_URL="$(printf '%s' "$APP_URL" | sed -E 's#/[^/]+$##')/${QUOTES_DB}"
# The baseline is applied directly rather than through `prisma migrate deploy`:
# this service carries two baseline directories (0_init and 00000000000000_init)
# and a deploy against a fresh database picks a fight about which one is history.
psql "$QUOTES_DB_URL" -q -v ON_ERROR_STOP=1 -f services/quotes-service/prisma/migrations/00000000000000_init/migration.sql >/dev/null
psql "$QUOTES_DB_URL" -q -v ON_ERROR_STOP=1 -f services/quotes-service/prisma/migrations/20261212091000_nexus_active_tenants/migration.sql >/dev/null
# The session functions first: the isolation migration asserts they exist rather
# than creating them, because it refuses to run on a schema with no tables and so
# can never be the thing that provides them. Same file and same order as
# apply-rls.sh and migrate-all.sh.
psql "$QUOTES_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210110000_tenant_functions.sql >/dev/null
psql "$QUOTES_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null
psql "$QUOTES_DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
-- A SECURITY DEFINER function revoked from PUBLIC is callable only by a role the
-- creating migration granted it to, and that migration cannot see this probe role:
-- it does not exist yet, and it holds no SELECT on "Quote" at migration time.
-- Without this line the guard dies with 42501 permission denied for function
-- nexus_active_tenants - measured, not assumed.
GRANT EXECUTE ON FUNCTION public.nexus_active_tenants(text) TO ${APP_ROLE};
SQL

say "unit: the wiring (no database)"
(cd packages/service-utils && $VITEST run src/__tests__/tenant-scope.test.ts)

say "database: isolation in both directions, with the negative control"
export NEXUS_TEST_ISOLATION_DATABASE_URL="$DB_URL"
export NEXUS_TEST_ISOLATION_APP_DATABASE_URL="$APP_URL"
export NEXUS_TEST_ISOLATION_APP_PASSWORD="$APP_PASSWORD"

say "database: the ticket API as the non-owner role (the per-service wiring gate)"
(cd tests/tenant-isolation && $VITEST run)
(cd services/ticket-service && $VITEST run src/__tests__/tenant-isolation.test.ts)

say "post-condition: the SLA sweep actually reads rows and actually writes them"
# A cross-tenant sweep that reads nothing returns 0, logs nothing and looks
# exactly like a clean run. This asserts the sweep flags two seeded tenants'
# overdue tickets and that both rows changed, with a control proving the harness
# can tell one tenant's row from two. It is red on main before the fix, which is
# the point: the sweep is inert there and every other gate passes.
(cd services/ticket-service && $VITEST run src/__tests__/sla-sweep-postcondition.test.ts)

say "database: the auth email lookups as the non-owner role"
(cd services/auth-service && AUTH_TEST_ISOLATION_DATABASE_URL="$AUTH_DB_URL" \
  AUTH_TEST_ISOLATION_APP_DATABASE_URL="$AUTH_APP_URL" \
  $VITEST run src/__tests__/tenant-isolation.test.ts)

say "unit: the login throttle fails open with no Redis (real client, closed port)"
# No mock here on purpose. The login harness stubs the throttle because it is not
# what that harness is about, and that stub is why no gate could see this: with
# Redis unavailable the throttle used to queue its command forever and hang the
# login request instead of failing open. This runs the real client against a port
# nothing listens on, so removing the bounds in login-throttle.ts turns this red.
(cd services/auth-service && REDIS_URL="redis://127.0.0.1:6390" $VITEST run src/__tests__/login-throttle.test.ts)

say "unit: an unavailable Redis fails the request instead of hanging it (real client, closed port)"
# The shared service factory registers the rate-limit store, so this is the
# launch-day shape: an authenticated request through createService while Redis is
# down. No mock: the client points at a port nothing listens on. Reverting the
# bounded defaults in packages/service-utils/src/redis.ts or the store's disabled
# offline queue in server.ts turns this red - and it HANGS rather than failing
# fast, which is why scripts/verify-redis-bounds-control.sh exists to prove it.
(cd packages/service-utils && REDIS_URL="redis://127.0.0.1:6391" $VITEST run src/__tests__/redis-unavailable.test.ts)

say "unit: the queue keeps its unbounded blocking read (opt-outs, not omissions)"
# A command deadline in the factory would cut off BullMQ's BRPOPLPUSH, which sits
# idle for seconds by design. That does not fail a test, it stalls a worker, so the
# queue's two opt-outs are asserted here and the control removes one of them.
(cd packages/queue && $VITEST run src/__tests__/redis-options.test.ts)

say "database: the crm routes as the non-owner role, including rows written before the policy"
# The deploy-time question: rows the owner wrote before any policy existed (the
# owner bypasses RLS, so that is exactly the shape of a live tenant's data on
# switch-on). They must stay visible to their own tenant, a stale tenant id must
# strand rather than destroy a row, and a NULL tenant id must be invisible to the
# app role.
(cd services/crm-service && CRM_TEST_ISOLATION_DATABASE_URL="$CRM_DB_URL" \
  CRM_TEST_ISOLATION_APP_DATABASE_URL="$CRM_APP_URL" \
  CRM_TEST_SHARING_DATABASE_URL="$CRM_DB_URL" \
  CRM_TEST_SHARING_APP_DATABASE_URL="$CRM_APP_URL" \
  $VITEST run src/__tests__/tenant-isolation.test.ts)

say "record sharing on both surfaces: the HTTP routes and the GraphQL endpoint"
# --no-file-parallelism, not one file per invocation. Every file here resets the database
# in beforeEach, so two of them in one parallel run race: the second file's reset wipes the
# first's fixtures mid-test, which surfaced as `expected 404 to be 403` - a sharing bug
# that was not one. Serialising the files fixes it for every file this invocation ever
# contains, so a third database suite cannot reintroduce the race by forgetting a list.
# What it costs: these files run one after the other instead of together, about a second of
# test time plus process startup, in a step that already spends minutes building databases.
# The unit run keeps its parallelism; this is scoped to the invocations that share a database.
#
# All three suites are named here because a behavioural sharing suite that never runs in CI
# reports green for a decision nobody made: record-sharing.test.ts was skipped in every run
# it ever had until it was added. The route-table and resolver-table tests prove the shape;
# these three prove a refused caller is refused.
(cd services/crm-service && CRM_TEST_SHARING_DATABASE_URL="$CRM_DB_URL" \
  CRM_TEST_SHARING_APP_DATABASE_URL="$CRM_APP_URL" \
  $VITEST run --no-file-parallelism \
    src/__tests__/record-sharing.test.ts \
    src/__tests__/record-sharing-hook.e2e.test.ts \
    src/__tests__/graphql-sharing.e2e.test.ts)

say "the sweeper role: the migration runs here, and its inventory is asserted"
# nexus_sweeper is the only role-bound cross-tenant policy in the system, and a
# migration nobody executes is a document. CI applies two NAMED migrations from
# infrastructure/postgres/migrations/, not the directory, so a new file there runs
# nowhere until this block runs it.
#
# The migration is idempotent and skips tables that do not exist yet (to_regclass
# ... CONTINUE), so running it before the blueprint tables exist produces a role
# with no grants, no policies and NO ERROR. That is why the tables are asserted
# first and the migration's own "0 table(s) not present" line is checked: a green
# run here must mean the migration had something to do.
#
# Two assertions in an earlier draft of this block were wrong and are corrected
# below, with the reason next to each: column privileges cannot be counted as
# three rows, because information_schema.column_privileges derives a SELECT row per
# column from the table grant; and relforcerowsecurity is NOT asserted, because
# this repository's rule is that FORCE applies only under nexus.force_rls=on,
# since forcing it unconditionally breaks every owner-run migration and
# maintenance job.
SWEEPER_DB=nexus_verify_sweeper
psql "$ADMIN_URL" -q -c "DROP DATABASE IF EXISTS \"${SWEEPER_DB}\" WITH (FORCE);" >/dev/null
psql "$ADMIN_URL" -q -c "CREATE DATABASE \"${SWEEPER_DB}\";" >/dev/null
SWEEPER_URL="${ADMIN_URL%/*}/${SWEEPER_DB}"
BLUEPRINT_DATABASE_URL="$SWEEPER_URL" $PRISMA migrate deploy \
  --schema services/blueprint-service/prisma/schema.prisma >/dev/null

# The three migrations a deployment applies before the sweeper role, in the order
# apply-rls.sh applies them: the tenant functions, the application role, and the
# tenant_isolation policies. They are here because the sweeper migration refuses to
# enable RLS on a table whose only policy would be the sweeper's - the ApprovalStep
# blackout - and a fixture database that never had application-side policies trips
# that guard on every table it touches. A database without them is not a deployment.
for _prereq in 20261210110000_tenant_functions.sql 20261210120200_app_role.sql 20261210120000_tenant_isolation_rls.sql; do
  psql "$SWEEPER_URL" -q -v ON_ERROR_STOP=1 -f "infrastructure/postgres/migrations/${_prereq}" >/dev/null
done

sweeper_fail=0
assert_eq() {  # <n> <name> <expected> <actual>
  if [ "$3" = "$4" ]; then
    printf '  ok  %s  %s\n' "$1" "$2"
  else
    printf '  FAIL %s  %s\n' "$1" "$2"
    printf '        expected: %s\n        actual:   %s\n' "$3" "$4"
    sweeper_fail=1
  fi
}
q() { psql "$SWEEPER_URL" -tAc "$1" 2>&1 | tr -d '\n'; }

# The tables the migration grants on must exist BEFORE it runs, or it skips them.
assert_eq 0 "blueprint tables exist before the migration runs" "t" \
  "$(q "SELECT CASE WHEN to_regclass('public.\"BlueprintRecordState\"') IS NOT NULL AND to_regclass('public.\"BlueprintTransition\"') IS NOT NULL THEN 't' ELSE 'f' END")"

# Two files, in the order apply-rls.sh applies them: the role file creates the
# role in every posture, and the grants file is the one that touches tables and so
# runs only where tenant isolation exists. This fixture is the policies shape, so
# both run.
psql "$SWEEPER_URL" -q -v ON_ERROR_STOP=1 \
  -f infrastructure/postgres/migrations/20261212000000_sweeper_role.sql >/dev/null
sweeper_notice=$(psql "$SWEEPER_URL" -q -v ON_ERROR_STOP=1 \
  -f infrastructure/postgres/migrations/20261212000010_sweeper_table_grants.sql 2>&1)
# The grant list spans several services, and this database carries blueprint's
# tables only, so the migration is expected to skip the rest. What must hold is
# that the grant block RAN and did not skip the two tables present here, which
# assertions 6 and 7 then prove by name.
sweeper_ran=$(printf '%s' "$sweeper_notice" | grep -c 'grant(s) applied')
assert_eq 1 "the migration reached its grant block and printed its inventory" "1" "$sweeper_ran"

assert_eq 2 "the role exists" "t" "$(q "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nexus_sweeper') THEN 't' ELSE 'f' END")"
assert_eq 3 "the role is a plain login role and nothing else" "false,false,false,false,false,true,false" \
  "$(q "SELECT rolsuper::text||','||rolbypassrls::text||','||rolcreatedb::text||','||rolcreaterole::text||','||rolreplication::text||','||rolcanlogin::text||','||rolinherit::text FROM pg_roles WHERE rolname='nexus_sweeper'")"
assert_eq 4 "it owns nothing" "0" \
  "$(q "SELECT count(*)::text FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE r.rolname='nexus_sweeper'")"
assert_eq 5 "no role is a member of it" "0" \
  "$(q "SELECT count(*)::text FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname='nexus_sweeper'")"
assert_eq 6 "table-level grants are exactly the two SELECTs" "BlueprintRecordState:SELECT,BlueprintTransition:SELECT" \
  "$(q "SELECT string_agg(table_name||':'||privilege_type, ',' ORDER BY table_name) FROM information_schema.table_privileges WHERE grantee='nexus_sweeper'")"
# Corrected: the UPDATE columns are the thing granted; a total row count also
# carries a SELECT row per column, derived from the table grant.
assert_eq 7 "column-level UPDATE grants are exactly the three SLA columns" "slaBreached,slaBreachedAt,updatedAt" \
  "$(q "SELECT string_agg(DISTINCT column_name, ',' ORDER BY column_name) FROM information_schema.column_privileges WHERE grantee='nexus_sweeper' AND privilege_type='UPDATE'")"
assert_eq 8 "both tables carry a sweeper policy, granted to the role alone" "BlueprintRecordState:{nexus_sweeper},BlueprintTransition:{nexus_sweeper}" \
  "$(q "SELECT string_agg(tablename||':'||roles::text, ',' ORDER BY tablename) FROM pg_policies WHERE 'nexus_sweeper' = ANY(roles)")"
assert_eq 9 "no policy anywhere is granted to PUBLIC" "0" \
  "$(q "SELECT count(*)::text FROM pg_policies WHERE 'public' = ANY(roles)")"
# Corrected: relrowsecurity only. FORCE is a deployment setting here, not a
# property the migration may impose on an owner-run database.
assert_eq 10 "row level security is enabled on both granted tables" "2" \
  "$(q "SELECT count(*)::text FROM pg_class WHERE relname IN ('BlueprintRecordState','BlueprintTransition') AND relrowsecurity")"
assert_eq 11 "the sweeper reads a granted table through its own policy" "0" \
  "$(psql "$SWEEPER_URL" -tAc 'SET ROLE nexus_sweeper; SELECT count(*) FROM public."BlueprintRecordState";' 2>&1 | tail -1 | tr -d '\n')"
# Playbook is in the same schema and deliberately outside the grants, so this is
# the database refusing, not a policy filtering: SQLSTATE 42501.
# `|| true`: this command is SUPPOSED to fail - the refusal is the result we
# assert on. Under `set -e` an unguarded capture of a failing command ends the
# script on the spot, so the case below never classified the message and the
# assertion that proves the refusal was killed by the refusal.
sweeper_refusal=$(psql "$SWEEPER_URL" -tAc 'SET ROLE nexus_sweeper; SELECT count(*) FROM public."Playbook";' 2>&1 || true)
case "$sweeper_refusal" in
  *"permission denied for table Playbook"*) sweeper_refusal="denied" ;;
esac
assert_eq 12 "the database refuses the sweeper a table outside its grants" "denied" "$sweeper_refusal"

# A guard nobody has seen fire is a comment. Take the application-side policy off
# one table and re-run: the migration must refuse to leave that table with the
# sweeper's policy as its only one. This runs last because it leaves the fixture
# in the state it is asserting against.
psql "$SWEEPER_URL" -q -c 'DROP POLICY tenant_isolation ON public."BlueprintRecordState";' >/dev/null
guard_out=$(psql "$SWEEPER_URL" -q -v ON_ERROR_STOP=1 \
  -f infrastructure/postgres/migrations/20261212000010_sweeper_table_grants.sql 2>&1 || true)
case "$guard_out" in
  *"blacks out the application role"*) guard_result="refused" ;;
  *) guard_result="passed" ;;
esac
assert_eq 13 "the migration refuses to leave a table with only a sweeper policy" "refused" "$guard_result"
# The BUILT database, not a file's execution. tenant_functions.sql used to assert
# that exactly one definition of the shared enumeration function existed, and it
# was the wrong place: a service's own Prisma migration can create the old
# zero-argument copy after that file has run, so the check could pass and be
# violated by the next migration in the same deploy. Asserted here it is a
# statement about the database, which is the only place it can fail usefully.
quotes_defs="$(psql "$QUOTES_DB_URL" -tAc "SELECT string_agg(p.oid::regprocedure::text, ',' ORDER BY p.oid::regprocedure::text) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'public' AND p.proname = 'nexus_active_tenants'" | tr -d '\n')"
assert_eq 14 "the built quotes database has exactly one nexus_active_tenants definition, and it is the text form" "nexus_active_tenants(text)" "$quotes_defs"

if [ "$sweeper_fail" -ne 0 ]; then
  echo "sweeper assertions FAILED" >&2
  exit 1
fi
say "sweeper assertions passed (15 of 15)"

say "tenant isolation suites passed"

say "post-condition: the quote-expiry poller actually expires a due quote"
# The poller is a timer with no request context, so the tenant extension fails
# closed inside it. Its own unit test stubs the client, which is the layer the
# bug lived in, so this runs the real extended client against a real database
# with the policies installed. Red on the unfixed poller, where it returns 0.
(cd services/quotes-service && QUOTES_TEST_ISOLATION_DATABASE_URL="$QUOTES_DB_URL" \
  QUOTES_TEST_ISOLATION_APP_DATABASE_URL="$QUOTES_APP_URL" \
  $VITEST run src/__tests__/quote-expiry-binding.test.ts)
