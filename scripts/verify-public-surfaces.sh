#!/usr/bin/env bash
#
# Verify the public surfaces under tenant isolation.
#
# For every unauthenticated route in portal-service, chatbot-service and
# comm-service this proves, against a real PostgreSQL database reached as the
# non-owner application role (nexus_app, NOSUPERUSER NOBYPASSRLS):
#
#   * the valid token / session / signature works and lands on the right tenant,
#   * a bogus one gets nothing,
#   * a second tenant's valid one still works,
#   * the pin admits nothing with the setting absent, empty or non-matching,
#   * NEGATIVE CONTROL: drop the pin and the valid case fails.
#
# It also proves an authenticated request in each service still returns its own
# tenant's rows, which is what tenantScopeMiddleware is there for.
#
# USAGE
#   NEXUS_VERIFY_ADMIN_DATABASE_URL=postgresql://user:pass@host:5432/postgres \
#     scripts/verify-public-surfaces.sh
#
# The admin URL needs CREATE DATABASE and CREATE ROLE. Three databases are created
# and left behind for inspection: nexus_verify_portal, nexus_verify_chatbot,
# nexus_verify_comm.
#
# MIGRATIONS: each service's init migration is applied, then this change's
# <date>_public_surface_policies migration, then the platform's catalog-derived RLS
# migration and the app-role migration (through scripts/db/apply-rls.sh). The
# superseded partial `0_init` in portal-service is skipped: it predates the full
# init and re-creates the same types and tables without IF NOT EXISTS, so applying
# it after 00000000000000_init fails on a fresh database. That is a pre-existing
# wart in the migration history, not something this change introduces.
#
set -uo pipefail
SUMMARY=()

ADMIN_URL="${NEXUS_VERIFY_ADMIN_DATABASE_URL:-postgresql://postgres@127.0.0.1:5432/postgres}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

APP_ROLE=nexus_app
APP_PASSWORD="${NEXUS_APP_PASSWORD:-app-password}"
PINS_MIGRATION=20261210140000_public_surface_policies

PRISMA="node ${ROOT}/node_modules/.pnpm/prisma@5.22.0/node_modules/prisma/build/index.js"
VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"
[ -f "${ROOT}/node_modules/.bin/vitest" ] && VITEST="${ROOT}/node_modules/.bin/vitest"
[ -f "${ROOT}/node_modules/.bin/prisma" ] && PRISMA="${ROOT}/node_modules/.bin/prisma"

say() { printf '\n=== %s\n' "$*"; }

say "checking the admin connection"
psql "$ADMIN_URL" -tAc 'SELECT version();' >/dev/null

prepare_database() {
  local db="$1" svc="$2"
  say "recreating ${db} and applying ${svc} migrations"

  psql "$ADMIN_URL" -q -c "DROP DATABASE IF EXISTS \"${db}\" WITH (FORCE);" >/dev/null
  psql "$ADMIN_URL" -q -c "CREATE DATABASE \"${db}\";" >/dev/null
  local db_url="${ADMIN_URL%/*}/${db}"

  # Init schema, then this change's pins. Order matters only in that the tables
  # must exist before a policy can be created on them.
  psql "$db_url" -q -v ON_ERROR_STOP=1 -f "services/${svc}/prisma/migrations/00000000000000_init/migration.sql" >/dev/null
  psql "$db_url" -q -v ON_ERROR_STOP=1 -f "services/${svc}/prisma/migrations/${PINS_MIGRATION}/migration.sql" >/dev/null

  # The platform's tenant policies and the non-owner role, exactly as production
  # applies them (scripts/db/apply-rls.sh runs the infrastructure migrations).
  # Both role passwords, because apply-rls.sh creates both roles on a fresh database
  # and refuses either one empty: nexus_app is the application identity and nexus_relay
  # is the only cross-tenant reader. This database is disposable.
  NEXUS_APP_PASSWORD_FILE="$(mktemp)" NEXUS_RELAY_DB_PASSWORD="verify-public-surfaces-relay" NEXUS_SWEEPER_DB_PASSWORD="verify-public-surfaces-sweeper" bash -c "printf '%s' '${APP_PASSWORD}' > \"\$NEXUS_APP_PASSWORD_FILE\"; scripts/db/apply-rls.sh --database '${db_url}'" >/dev/null

  printf '%s' "$db_url"
}

APP_URL_FOR() {
  # Same host and port, application role credentials.
  printf '%s' "$1" | sed -E "s#^(postgres(ql)?://)[^@/]+@#\\1${APP_ROLE}:${APP_PASSWORD}@#"
}

# One line per suite for the summary, whatever the suite did.
summarise() {
  local svc="$1" status="$2" log="$3" counts
  counts="$(grep -E '^ +Tests +' "$log" | tail -1 | sed 's/^ *//')"
  [ -n "$counts" ] || counts="no test summary (the suite did not collect)"
  if [ "$status" -eq 0 ]; then
    printf '%-16s PASS  %s' "$svc" "$counts"
  else
    printf '%-16s FAIL  %s' "$svc" "$counts"
  fi
}

# Every suite runs even when an earlier one fails: three honest counts from one
# invocation are the point, and a failure in the first suite must not hide the
# state of the other two.
run_suite() {
  local svc="$1" db="$2" app_var="$3" owner_var="$4"
  local db_url="${ADMIN_URL%/*}/${db}"
  local app_url log status
  app_url="$(APP_URL_FOR "$db_url")"
  log="/tmp/verify-${svc}.log"

  say "suite: ${svc}"
  (
    cd "services/${svc}"
    env "${app_var}=${app_url}" "${owner_var}=${db_url}" $VITEST run src/__tests__/public-surfaces.e2e.test.ts
  ) >"$log" 2>&1
  status=$?
  cat "$log"
  SUMMARY+=("$(summarise "$svc" "$status" "$log")")
  return 0
}

say "generating the Prisma clients the suites import"
for svc in portal-service chatbot-service comm-service; do
  $PRISMA generate --schema "services/${svc}/prisma/schema.prisma" >/dev/null 2>&1 || true
done
for client in portal chatbot comm; do
  [ -d "node_modules/.prisma/${client}-client" ] || {
    printf 'no Prisma client at node_modules/.prisma/%s-client; run pnpm install && pnpm db:generate\n' "$client" >&2
    exit 1
  }
done

prepare_database nexus_verify_portal portal-service >/dev/null
prepare_database nexus_verify_chatbot chatbot-service >/dev/null
prepare_database nexus_verify_comm comm-service >/dev/null

# Every suite reads the same canonical pair, the one the Tenant suites job exports:
# NEXUS_TEST_ISOLATION_APP_DATABASE_URL for the app role and NEXUS_TEST_ISOLATION_DATABASE_URL
# for the owner. Per-service names were four idiosyncratic spellings of one idea, and a suite
# that reads the wrong one skips instead of failing.
for pair in "portal-service nexus_verify_portal" "chatbot-service nexus_verify_chatbot" "comm-service nexus_verify_comm"; do
  set -- $pair
  run_suite "$1" "$2" NEXUS_TEST_ISOLATION_APP_DATABASE_URL NEXUS_TEST_ISOLATION_DATABASE_URL
done

say "summary"
overall=0
for line in "${SUMMARY[@]}"; do
  printf '%s\n' "$line"
  case "$line" in *FAIL*) overall=1 ;; esac
done
if [ "$overall" -ne 0 ]; then
  say "public-surface suites FAILED"
  exit 1
fi
say "public-surface suites passed"
