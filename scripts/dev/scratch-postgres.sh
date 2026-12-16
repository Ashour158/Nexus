#!/usr/bin/env bash
#
# A throwaway Postgres for one service's suites, built the way production builds a
# database: the service's own migrations, the tenant functions, the tenant_isolation
# policies, and a non-owner application role.
#
# WHY THIS EXISTS: a suite that skips itself without a database reports green for a
# decision nobody made, and a red that says "expected [...] to be undefined" tells you
# nothing. Building the database locally turns a ten-minute CI round into a two-second
# answer, and it is the only way to see what a Prisma error actually says.
#
# USAGE
#   scripts/dev/scratch-postgres.sh start crm-service
#   # prints the two URLs; then:
#   CRM_TEST_SHARING_DATABASE_URL=<owner url> CRM_TEST_SHARING_APP_DATABASE_URL=<app url> \
#     (cd services/crm-service && npx vitest run src/__tests__/record-sharing.test.ts)
#   scripts/dev/scratch-postgres.sh stop crm-service
#
# ENV
#   PG_BIN      directory holding initdb/pg_ctl/postgres (default: whatever is on PATH)
#   SCRATCH_DIR where clusters live (default: /tmp/nexus-scratch-pg)
#   PORT        first port to try (default: 5434)
#   APP_PASSWORD password for the application role (default: app_pw, local only)
#
# The cluster is disposable: stop it and delete the directory. It is bound to 127.0.0.1.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRATCH_DIR="${SCRATCH_DIR:-/tmp/nexus-scratch-pg}"
APP_ROLE=nexus_app
APP_PASSWORD="${APP_PASSWORD:-app_pw}"
PORT="${PORT:-5434}"
PG_BIN="${PG_BIN:-}"

die() { printf '%s\n' "$*" >&2; exit 1; }

bin() {
  if [ -n "$PG_BIN" ]; then printf '%s/%s' "$PG_BIN" "$1"; else command -v "$1" || die "no $1 on PATH; set PG_BIN"; fi
}

action="${1:-}"
service="${2:-crm-service}"
[ -n "$action" ] || die "usage: $0 start|stop <service>"
[ -d "$ROOT/services/$service" ] || die "no such service: $service"

data="$SCRATCH_DIR/$service"
db="nexus_scratch_${service//-/_}"

stop_cluster() {
  if [ -d "$data" ] && [ -f "$data/postmaster.pid" ]; then
    "$(bin pg_ctl)" -D "$data" stop -m fast >/dev/null
    echo "stopped $service"
  else
    echo "no cluster for $service"
  fi
}

start_cluster() {
  mkdir -p "$SCRATCH_DIR"
  if [ ! -d "$data" ]; then
    "$(bin initdb)" -D "$data" -U postgres --auth=trust >/dev/null
  fi
  if [ ! -f "$data/postmaster.pid" ]; then
    "$(bin pg_ctl)" -D "$data" -o "-p $PORT -k /tmp" -l "$data/server.log" start >/dev/null
    sleep 1
  fi
  psql_admin="psql -h 127.0.0.1 -p $PORT -U postgres"

  if ! $psql_admin -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'" | grep -q 1; then
    $psql_admin -c "CREATE DATABASE \"$db\";" >/dev/null
  fi
  $psql_admin -d "$db" -tAc "SELECT 1 FROM pg_roles WHERE rolname = '$APP_ROLE'" | grep -q 1 \
    || $psql_admin -d "$db" -c "CREATE ROLE $APP_ROLE LOGIN PASSWORD '$APP_PASSWORD' NOSUPERUSER NOBYPASSRLS;" >/dev/null

  owner_url="postgresql://postgres@127.0.0.1:$PORT/$db"
  app_url="postgresql://$APP_ROLE:$APP_PASSWORD@127.0.0.1:$PORT/$db"

  echo "migrating $service ..."
  case "$service" in
    quotes-service)
      # Two baseline directories; a deploy against a fresh database argues about which
      # one is history, so the baseline is applied directly, as verify-tenant-isolation.sh does.
      psql "$owner_url" -q -v ON_ERROR_STOP=1 -f "$ROOT/services/quotes-service/prisma/migrations/00000000000000_init/migration.sql"
      psql "$owner_url" -q -v ON_ERROR_STOP=1 -f "$ROOT/services/quotes-service/prisma/migrations/20261212091000_nexus_active_tenants/migration.sql"
      ;;
    *)
      # Each schema names its own URL variable (CRM_DATABASE_URL, FINANCE_DATABASE_URL,
      # ...), so read the name out of the schema rather than guessing DATABASE_URL.
      url_var=$(grep -oE 'env\("[A-Z0-9_]+"\)' "$ROOT/services/$service/prisma/schema.prisma" | head -1 | sed -E 's/env\("(.*)"\)/\1/')
      [ -n "$url_var" ] || die "no datasource url env() in services/$service/prisma/schema.prisma"
      (cd "$ROOT/services/$service" && env "$url_var=$owner_url" npx prisma migrate deploy >/dev/null) \
        || die "prisma migrate deploy failed for $service"
      ;;
  esac

  # The session functions first: the isolation migration asserts they exist rather than
  # creating them. Same order as apply-rls.sh and migrate-all.sh.
  psql "$owner_url" -q -v ON_ERROR_STOP=1 -f "$ROOT/infrastructure/postgres/migrations/20261210110000_tenant_functions.sql"
  psql "$owner_url" -q -v ON_ERROR_STOP=1 -f "$ROOT/infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql"
  psql "$owner_url" -q -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA public TO $APP_ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $APP_ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $APP_ROLE;
SQL

  policies=$(psql "$owner_url" -tAc "SELECT count(*) FROM pg_policies WHERE schemaname='public'")
  echo "ready: $service on port $PORT, $policies tenant_isolation policies"
  echo "  owner: $owner_url"
  echo "  app:   $app_url"
}

case "$action" in
  start) start_cluster ;;
  stop) stop_cluster ;;
  *) die "usage: $0 start|stop <service>" ;;
esac
