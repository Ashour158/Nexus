#!/usr/bin/env bash
# From the repository root after generating Prisma clients and building packages:
#   bash scripts/dev/scratch-postgres.sh storage-service
#   PG_BIN=/path/to/pgsql/bin bash scripts/dev/scratch-postgres.sh crm-service
#
# A single service's tenant suite, against a new private cluster. The owner and
# app connections exist only during the command. This never attaches to a
# configured server, reuses a data directory or prints connection secrets.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
service="${1:-}"
[[ $# == 1 && "$service" =~ ^[a-z][a-z0-9-]+$ && -f "services/$service/prisma/schema.prisma" ]] ||
  { echo 'Usage: bash scripts/dev/scratch-postgres.sh <service>' >&2; exit 2; }
export LC_ALL=C
shopt -s nullglob
files=("services/$service"/prisma/migrations/*/migration.sql)
(("${#files[@]}" > 0)) || { echo 'No service migrations found' >&2; exit 2; }
if [[ -n "${PG_BIN:-}" ]]; then export PATH="$PG_BIN:$PATH"; fi
for tool in node pg_ctl initdb psql; do command -v "$tool" >/dev/null || exit 2; done

# Do not inherit a DBA's connection defaults or test URLs for other databases.
for name in ${!PG@} ${!QA_@} ${!NEXUS_TEST_@}; do unset "$name"; done
unset DATABASE_URL PSQLRC
export PSQLRC=/dev/null
password() { node -p 'require("node:crypto").randomBytes(32).toString("hex")'; }
port() { node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
export PGUSER=postgres PGHOST=127.0.0.1
PGPASSWORD=$(password)
PGPORT=$(port)
# The auth service checks this exact port. A collision must fail at startup.
if [[ "$service" == auth-service ]]; then PGPORT=55381; fi
export PGPASSWORD PGPORT
db="nexus_suite_${service//-/_}"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/nexus-suite.XXXXXXXX")
scratch=$(cd "$scratch" && pwd -P)
data="$scratch/data"
cleanup() {
  if [[ -f "$data/postmaster.pid" ]]; then
    pg_ctl -D "$data" -m fast -w stop >/dev/null || { echo "Could not stop $data" >&2; return 1; }
  fi
  [[ "$scratch" == /*/nexus-suite.???????? && "$(cd "$scratch" && pwd -P)" == "$scratch" ]] || return 1
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
printf '%s\n' "$PGPASSWORD" > "$scratch/init.pass"
initdb -D "$data" -U postgres --auth=scram-sha-256 --pwfile="$scratch/init.pass" --locale=C --encoding=UTF8 >/dev/null
printf "\nunix_socket_directories = ''\n" >> "$data/postgresql.conf"
pg_ctl -D "$data" -l "$scratch/postgres.log" -o "-h 127.0.0.1 -p $PGPORT" -w start >/dev/null || {
  tail -n 10 "$scratch/postgres.log" >&2
  exit 1
}
psql -X -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE \"$db\"" >/dev/null

# Keep the order used by .github/workflows/tenant-suites.yml, including the
# application role before migrations that reference it.
sql() { psql -X -q -v ON_ERROR_STOP=1 -d "$db" "$@" >/dev/null; }
for file in infrastructure/postgres/migrations/20261210120200_app_role.sql \
            infrastructure/postgres/migrations/20261210110000_tenant_functions.sql "${files[@]}"; do
  sql -f "$file"
done
app_pass=$(password)
if [[ "$service" != auth-service ]]; then
  NEXUS_APP_DB_PASSWORD="$app_pass" NEXUS_SWEEPER_DB_PASSWORD="$(password)" NEXUS_RELAY_DB_PASSWORD="$(password)" \
    bash scripts/db/apply-rls.sh --database "postgresql://postgres@127.0.0.1:$PGPORT/$db=policies"
else
  sql -c "ALTER ROLE nexus_app PASSWORD '$app_pass'"
fi
PGPASSWORD="$app_pass" psql -X -U nexus_app -v ON_ERROR_STOP=1 -d "$db" -f scripts/ci/assert-tenant-policies.sql

case "$service" in
  auth-service) qa=qa_r9_auth; key=QA_AUTH_DATABASE_URL ;;
  crm-service) qa=qa_crm; key=QA_CRM_DATABASE_URL ;;
  planning-service) qa=qa_planning; key=QA_PLANNING_DATABASE_URL ;;
  portal-service) qa=qa_portal; key=COMMERCIAL_TEST_PORTAL_URL ;;
  *) qa='' ;;
esac
if [[ -n "$qa" ]]; then
  psql -X -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$qa\" TEMPLATE \"$db\"" >/dev/null
  export "$key=postgresql://postgres:$PGPASSWORD@127.0.0.1:$PGPORT/$qa"
fi
export NEXUS_TEST_ISOLATION_DATABASE_URL="postgresql://postgres:$PGPASSWORD@127.0.0.1:$PGPORT/$db"
export NEXUS_TEST_ISOLATION_APP_DATABASE_URL="postgresql://nexus_app:$app_pass@127.0.0.1:$PGPORT/$db"
export NEXUS_TEST_ISOLATION_APP_PASSWORD="$app_pass"
export NODE_ENV=test AUDIT_TRAIL=off LOG_LEVEL=silent
export JWT_SECRET="$(password)" SUITE_HTTP_PORT="$(port)"
node scripts/ci/run-tenant-suite.mjs "$service" "$scratch/results.json"
node scripts/ci/tenant-suite-results.mjs "$service" "$scratch/results.json" "$scratch/cases.json"
