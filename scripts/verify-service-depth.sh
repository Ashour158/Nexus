#!/usr/bin/env bash
#
# Verify the service-depth slice end to end against a real PostgreSQL.
#
# This is the command that makes the slice's claim checkable. It creates three
# throwaway databases, brings their schemas up, and runs every suite that drives
# a real service against real SQL:
#
#   ticket-service     CSAT capture and omnichannel routing
#   knowledge-service  categories, article search, internal article lookup
#   crm-service        enrichment writes, provenance, field-permission refusal
#   tests/service-depth  ticket-service hydrating article titles from
#                        knowledge-service over HTTP (two live services)
#   service-utils      role-grant audit for the knowledge namespace
#
# WHAT THIS SCRIPT DOES NOT MEASURE: tenant isolation. Its databases come up
# through `migrate deploy`, which installs the schema a deploy installs, but no
# row-level security policies - those are applied by
# infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql, and
# they only bind a NON-OWNER role. The crm suite's "does not enrich another
# tenant's record" is an application-filter assertion: it proves the service
# passes the right tenantId, not that the database would refuse the read.
# Isolation is measured by scripts/verify-tenant-isolation.sh, which connects as
# a NOBYPASSRLS role.
#
# HISTORY, so the next reader does not have to rediscover it: this script used
# `prisma db push` for knowledge-service and crm-service, and justified it with a
# comment claiming their migration histories could not replay. That was false -
# both chains apply from empty in about a second - and the justification was the
# kind of thing that gets copied into the next script. The schemas now come up the
# way a deploy brings them up. The assertions are unchanged: this script measured
# the same behaviours before and after.
#
# USAGE
#   NEXUS_VERIFY_ADMIN_DATABASE_URL=postgresql://user:pass@host:5432/postgres \
#     scripts/verify-service-depth.sh
#
# The admin URL needs CREATE DATABASE. Defaults to a local Postgres on 5432.
# Nothing here touches an existing application database: every database this
# script uses is created by it, named nexus_verify_*, and left in place for
# inspection. Drop them when you are done.
#
set -euo pipefail

ADMIN_URL="${NEXUS_VERIFY_ADMIN_DATABASE_URL:-postgresql://postgres@127.0.0.1:5432/postgres}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Absolute paths: the suites run from service directories, and a relative path
# to a hoisted package breaks the moment the working directory changes.
PRISMA="node ${ROOT}/node_modules/.pnpm/prisma@5.22.0/node_modules/prisma/build/index.js"
VITEST="node ${ROOT}/node_modules/.pnpm/vitest@1.6.1_@types+node@20.19.39_jsdom@24.1.0_terser@5.46.2/node_modules/vitest/vitest.mjs"

say() { printf '\n=== %s\n' "$*"; }

say "checking the admin connection"
psql "$ADMIN_URL" -tAc 'SELECT version();' >/dev/null

create_db() {
  local name="$1"
  if psql "$ADMIN_URL" -tAc "SELECT 1 FROM pg_database WHERE datname='${name}'" | grep -q 1; then
    say "dropping and recreating ${name}"
    psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${name}\" WITH (FORCE);" >/dev/null
  fi
  psql "$ADMIN_URL" -c "CREATE DATABASE \"${name}\";" >/dev/null
}

url_for() {
  # Swap the database name in the admin URL, keeping credentials and host.
  local name="$1"
  printf '%s' "${ADMIN_URL%/*}/${name}"
}

TICKET_DB=nexus_verify_ticket
KNOWLEDGE_DB=nexus_verify_knowledge
CRM_DB=nexus_verify_crm

create_db "$TICKET_DB"
create_db "$KNOWLEDGE_DB"
create_db "$CRM_DB"

TICKET_URL="$(url_for "$TICKET_DB")"
KNOWLEDGE_URL="$(url_for "$KNOWLEDGE_DB")"
CRM_URL="$(url_for "$CRM_DB")"

# ticket-service has a healthy migration history, so the real migrations run.
say "ticket-service: prisma migrate deploy"
TICKET_DATABASE_URL="$TICKET_URL" $PRISMA migrate deploy \
  --schema services/ticket-service/prisma/schema.prisma

# knowledge-service and crm-service migration histories contain duplicate
# baseline folders (0_init and _init), so `migrate deploy` cannot replay them.
# Their schemas come from the Prisma schema, and this slice's migrations are
# applied directly: both are written to be idempotent.
say "knowledge-service: prisma migrate deploy"
KNOWLEDGE_DATABASE_URL="$KNOWLEDGE_URL" $PRISMA migrate deploy \
  --schema services/knowledge-service/prisma/schema.prisma

say "crm-service: prisma migrate deploy"
CRM_DATABASE_URL="$CRM_URL" $PRISMA migrate deploy \
  --schema services/crm-service/prisma/schema.prisma

say "generating Prisma clients"
# `prisma generate` can fail in an environment where it decides it must install
# itself (offline, or a node_modules that is not a normal directory). The suites
# only need a generated client to exist, so generate when possible and then
# verify, rather than failing on the generator's own bookkeeping.
gen() {
  local schema="$1" client="$2"
  if ! $PRISMA generate --schema "$schema" >/dev/null 2>&1; then
    printf '  warning: prisma generate failed for %s; checking the existing client\n' "$schema"
  fi
  [ -d "node_modules/.prisma/${client}-client" ] || die \
    "no Prisma client at node_modules/.prisma/${client}-client. Run pnpm install && pnpm db:generate."
}
gen services/ticket-service/prisma/schema.prisma ticket
gen services/knowledge-service/prisma/schema.prisma knowledge
gen services/crm-service/prisma/schema.prisma crm

say "checking that the new test files import only declared dependencies"
# A hoisted package resolves on a developer machine and fails on a clean tree
# with TS2307. This is the check that catches it before CI does.
node scripts/check-test-deps.mjs \
  services/ticket-service/src/__tests__ \
  services/knowledge-service/src/__tests__ \
  services/crm-service/src/__tests__ \
  packages/service-utils/src/__tests__ \
  tests/service-depth

say "building the workspace packages the services import"
TSC="node ${ROOT}/node_modules/typescript/bin/tsc"
# ORDER MATTERS, and this order is the fix for a bug this script had on a clean
# clone: packages/kafka imports @nexus/service-utils/request-context, so building
# kafka before service-utils fails with TS2307 on a tree where service-utils has
# not been built yet. It never showed up on a developer machine, where the
# packages were already built from an earlier session.
for pkg in shared-types security cache service-utils kafka queue outbox; do
  (cd "packages/$pkg" && $TSC -p tsconfig.json >/dev/null)
done

export NEXUS_TEST_TICKET_DATABASE_URL="$TICKET_URL"
export NEXUS_TEST_KNOWLEDGE_DATABASE_URL="$KNOWLEDGE_URL"
export NEXUS_TEST_CRM_DATABASE_URL="$CRM_URL"

say "ticket-service: CSAT + routing"
(cd services/ticket-service && $VITEST run)

say "knowledge-service: knowledge base depth"
(cd services/knowledge-service && $VITEST run src/__tests__/kb-depth.e2e.test.ts)

say "crm-service: data enrichment"
(cd services/crm-service && $VITEST run src/__tests__/enrichment.e2e.test.ts)

say "service-utils: role-grant audit"
(cd packages/service-utils && $VITEST run src/__tests__/rbac-grants.test.ts)

say "cross-service: ticket article links over HTTP"
(cd tests/service-depth && $VITEST run)

say "all service-depth suites passed"
