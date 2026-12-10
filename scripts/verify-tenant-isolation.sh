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
APP_ROLE=nexus_isolation_probe
APP_PASSWORD=probe-password

say() { printf '\n=== %s\n' "$*"; }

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

say "loading the ticket schema into ${DB} and installing the platform policies"
TICKET_DATABASE_URL="$DB_URL" $PRISMA migrate deploy --schema services/ticket-service/prisma/schema.prisma >/dev/null
psql "$DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null

say "loading the auth schema into ${AUTH_DB} and installing the platform policies"
# `db push`, not `migrate deploy`: auth-service's own migration chain does not
# apply to a fresh database (20260428210000_create_sso_config fails 42P07,
# duplicate index). That is a pre-existing defect in those migrations, reported
# separately; this harness only needs the resulting schema.
AUTH_DATABASE_URL="$AUTH_DB_URL" $PRISMA db push --skip-generate --accept-data-loss --schema services/auth-service/prisma/schema.prisma >/dev/null 2>&1
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 -f infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql >/dev/null
# The service-specific policy migrations are applied explicitly because the
# harness above used `db push`. In a deploy they ride scripts/db/apply-rls.sh,
# not `migrate deploy`, for as long as auth's own chain is broken (see note above).
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 \
  -f services/auth-service/prisma/migrations/20261211150000_auth_email_lookup_policy/migration.sql >/dev/null
psql "$AUTH_DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
SQL
# The suite connects as the non-owner role the deploy uses. Policies apply to it;
# they would not apply to the owner.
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
$PRISMA generate --schema services/ticket-service/prisma/schema.prisma >/dev/null 2>&1 || true
AUTH_DATABASE_URL="postgresql://unused@127.0.0.1:1/unused" $PRISMA generate --schema services/auth-service/prisma/schema.prisma >/dev/null 2>&1 || true
[ -d node_modules/.prisma/ticket-client ] || {
  printf 'no Prisma client at node_modules/.prisma/ticket-client; run pnpm install && pnpm db:generate\n' >&2
  exit 1
}

say "building the packages the suite imports"
for pkg in shared-types security cache kafka queue outbox service-utils; do
  (cd "packages/$pkg" && $TSC -p tsconfig.json >/dev/null)
done

say "unit: the wiring (no database)"
(cd packages/service-utils && $VITEST run src/__tests__/tenant-scope.test.ts)

say "database: isolation in both directions, with the negative control"
export NEXUS_TEST_ISOLATION_DATABASE_URL="$DB_URL"
export NEXUS_TEST_ISOLATION_APP_DATABASE_URL="$APP_URL"
export NEXUS_TEST_ISOLATION_APP_PASSWORD="$APP_PASSWORD"

say "database: the ticket API as the non-owner role (the per-service wiring gate)"
(cd tests/tenant-isolation && $VITEST run)
(cd services/ticket-service && $VITEST run src/__tests__/tenant-isolation.test.ts)

say "database: the auth email lookups as the non-owner role"
(cd services/auth-service && AUTH_TEST_ISOLATION_DATABASE_URL="$AUTH_DB_URL" \
  AUTH_TEST_ISOLATION_APP_DATABASE_URL="$AUTH_APP_URL" \
  $VITEST run src/__tests__/tenant-isolation.test.ts)

say "tenant isolation suites passed"
