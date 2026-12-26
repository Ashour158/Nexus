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
# --crm-recovery exercises only this script's new, private cluster.
recovery=0
if [[ ${1:-} == --crm-recovery && $# == 1 ]]; then
  recovery=1
  set -- crm-service
fi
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

if (( recovery )); then
  # Only synthetic records. No application configuration or remote targets.
  for tool in pg_dump pg_restore gpg; do command -v "$tool" >/dev/null || exit 2; done
  sql <<'SQL'
INSERT INTO "Account" ("id","tenantId","ownerId","name","updatedAt")
SELECT 'a'||n, 'tenant-'||(n%2), 'owner-'||(n%500), 'Account '||n, now()
FROM generate_series(1,100000) n;
INSERT INTO "Activity" ("id","tenantId","ownerId","type","subject","accountId","updatedAt")
SELECT 't'||n, 'tenant-'||(n%2), 'owner-'||(n%500), 'CALL', 'Call '||n, 'a'||(1+(n-1)%100000), now()
FROM generate_series(1,1000000) n;
SQL
  audit() {
    local target="$1" tenant counts
    for tenant in tenant-0 tenant-1 unknown; do
      counts=$(PGPASSWORD="$app_pass" PGOPTIONS="-c app.current_tenant_id=$tenant" psql -X -Atq -v ON_ERROR_STOP=1 -U nexus_app -d "$target" <<'SQL'
SELECT count(*), count(*) FILTER (WHERE "tenantId" <> current_setting('app.current_tenant_id')) FROM "Account";
SELECT count(*), count(*) FILTER (WHERE "tenantId" <> current_setting('app.current_tenant_id')) FROM "Activity";
SQL
)
      counts=$(printf '%s' "$counts" | tr -d '\r')
      if [[ "$tenant" == unknown ]]; then
        [[ "$counts" == $'0|0\n0|0' ]] || exit 1
      else
        [[ "$counts" == $'50000|0\n500000|0' ]] || exit 1
      fi
    done
    psql -X -Atq -v ON_ERROR_STOP=1 -d "$target" <<'SQL' | sha256sum
COPY (SELECT * FROM "Account" ORDER BY id) TO STDOUT;
COPY (SELECT * FROM "Activity" ORDER BY id) TO STDOUT;
SQL
  }
  original=$(audit "$db")
  export GNUPGHOME="$scratch/gpg"
  mkdir -m 700 "$GNUPGHOME"
  password > "$scratch/key"
  pg_dump -Fc -d "$db" | gpg --batch --pinentry-mode loopback --passphrase-file "$scratch/key" \
    --symmetric --cipher-algo AES256 --output "$scratch/backup.gpg"
  started=$SECONDS
  psql -X -v ON_ERROR_STOP=1 -d postgres -c 'CREATE DATABASE nexus_recovery_crm' >/dev/null
  gpg --batch --pinentry-mode loopback --passphrase-file "$scratch/key" --decrypt "$scratch/backup.gpg" |
    pg_restore --exit-on-error -d nexus_recovery_crm
  restored=$(audit nexus_recovery_crm)
  [[ -n "$original" && "$restored" == "$original" ]] || exit 1
  echo "CRM restore matched 100000 accounts and 1000000 activities. Tenant checks passed. Restore and audit took $((SECONDS-started))s."
  exit 0
fi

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
