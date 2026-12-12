#!/usr/bin/env bash
# Nexus production migration runner — Docker-only, no host Node required.
#
# Applies every service's committed Prisma migrations with `prisma migrate
# deploy`, using the service's own production image as a one-off container and
# bind-mounting the repository's migrations read-only. Nothing is installed on
# the host, and no container needs to be running first, so this works on the
# very first deploy.
#
# Why a one-off container instead of the long-running one: the runtime images
# ship the generated Prisma client (node_modules/.prisma/<svc>-client) but not
# the repository's prisma/ directory. Prisma resolves migrations relative to the
# schema it is given, so the migrations must land next to that generated schema.
# scripts/db/baseline-cutover.sh does the same thing by hand.
#
#   scripts/prod/migrate.sh                  # apply pending migrations
#   scripts/prod/migrate.sh --dry-run        # list what would run, change nothing
#   scripts/prod/migrate.sh --create-missing-dbs   # create databases compose needs
#   scripts/prod/migrate.sh --baseline       # record baselines as applied (no SQL)
#
# Exit codes: 0 all services up to date, 1 at least one service failed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

DRY_RUN=0
CREATE_DBS=0
BASELINE=0

usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --create-missing-dbs) CREATE_DBS=1; shift ;;
    --baseline) BASELINE=1; shift ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo

# The service list and its order live in one recorded place, shared with
# scripts/db-migrate-all.sh, so the two drivers cannot disagree about which
# schemas exist or what order they migrate in.
# shellcheck source=scripts/db/migration-manifest.sh
. "$PWD/scripts/db/migration-manifest.sh"

psql_nexus() {
  # $1 = database, remaining args = psql args
  local db="$1"; shift
  nexus_compose exec -T postgres \
    psql -X -q -U nexus -d "$db" "$@"
}

# ─── databases compose connects to ──────────────────────────────────────────
wanted_databases() {
  nexus_compose config 2>/dev/null \
    | grep -oE 'postgresql://[^"[:space:]]+' \
    | sed -E 's#.*@[^/]*/([A-Za-z0-9_]+).*#\1#' \
    | grep -E '^nexus' | sort -u
}

ensure_databases() {
  local existing missing="" db
  existing="$(psql_nexus postgres -A -t -c "select datname from pg_database" 2>/dev/null || true)"
  [ -n "$existing" ] || die "cannot reach Postgres to check databases; is the postgres service up?"
  for db in $(wanted_databases); do
    grep -qx -- "$db" <<< "$existing" || missing="$missing $db"
  done
  [ -n "$missing" ] || { ok "all databases compose needs already exist"; return 0; }

  for db in $missing; do
    case "$db" in
      *[!A-Za-z0-9_]*) die "refusing to create database with unsafe name: $db" ;;
    esac
    if [ "$DRY_RUN" -eq 1 ]; then
      log "  would create database $db"
    else
      # Tolerate "already exists": the existence check above can race another
      # deploy or a database created between the two calls, and failing here
      # would stop a deploy that has nothing wrong with it.
      out="$(psql_nexus postgres -c "CREATE DATABASE \"$db\"" 2>&1)" \
        || case "$out" in
             *"already exists"*) : ;;
             *) die "failed to create database $db: $out" ;;
           esac
      ok "created database $db"
    fi
  done
}

# ─── per-service migration ──────────────────────────────────────────────────
# The recorded order, restricted to what the production stack actually runs.
# A schema in the tree that the manifest does not know about is a hard error:
# that is how the old hardcoded list silently missed twenty-two services.
migration_services() {
  local svc in_stack
  manifest_verify || die "the migration manifest and the tree disagree; refusing to migrate a partial list"
  for svc in $(manifest_services_all); do
    in_stack=0
    for running in $(nexus_compose config --services 2>/dev/null); do
      [ "$running" = "$svc" ] && in_stack=1 && break
    done
    if [ "$in_stack" -eq 0 ]; then
      log "  skipping $svc: $(manifest_reason_for_skip "$svc" 2>/dev/null || echo 'not in the compose stack')"
      continue
    fi
    printf '%s\n' "$svc"
  done
}

client_dir_for() {
  local svc="$1" out
  out="$(sed -n 's/^[[:space:]]*output[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' "services/$svc/prisma/schema.prisma" | head -n1)"
  if [ -n "$out" ]; then
    basename "$out"
  else
    printf '%s-client\n' "${svc%-service}"
  fi
}

datasource_var_for() {
  sed -n 's/^[[:space:]]*url[[:space:]]*=[[:space:]]*env("\([A-Z0-9_]*\)").*/\1/p' \
    "services/$1/prisma/schema.prisma" | head -n1
}

# Prisma reports P3005 when a database already has tables but no migration
# history — exactly the state production was left in by years of `db push`.
# Resolving that automatically would silently mark unapplied migrations as
# applied, so it stops and hands the operator the documented command.
detect_unbaselined() {
  local svc="$1" var db has_history has_tables
  var="$(datasource_var_for "$svc")"
  [ -n "$var" ] || return 0
  db="$(dotenv_value "$var" "$NEXUS_ENV_FILE")"
  # The env file holds a full URL; take the database name off the end.
  db="${db##*/}"
  case "$db" in nexus*) ;; *) return 0 ;; esac
  has_history="$(psql_nexus "$db" -A -t -c "select to_regclass('public._prisma_migrations') is not null" 2>/dev/null || echo '')"
  [ "$has_history" = "f" ] || return 0
  has_tables="$(psql_nexus "$db" -A -t -c "select count(*) from information_schema.tables where table_schema='public'" 2>/dev/null || echo 0)"
  [ "${has_tables:-0}" -gt 0 ] || return 0
  printf '%s\n' "$db"
}

run_one() {
  local svc="$1" client migdir var
  client="$(client_dir_for "$svc")"
  migdir="$PWD/services/$svc/prisma/migrations"
  var="$(datasource_var_for "$svc")"

  if [ -n "$var" ] && [ -z "$(dotenv_value "$var" "$NEXUS_ENV_FILE")" ]; then
    fail "$svc: $var is not set in $NEXUS_ENV_FILE, so this service has no database to migrate"
    return 1
  fi

  local unbaselined
  unbaselined="$(detect_unbaselined "$svc" 2>/dev/null || true)"
  if [ -n "$unbaselined" ]; then
    fail "$svc: database $unbaselined already has tables but no migration history (Prisma P3005).
       Production was built with 'prisma db push', so the baseline must be recorded once:
         scripts/db/migrate-deploy.sh $svc <container> $client --baseline
       or run the whole cutover: scripts/db/baseline-cutover.sh
       Nothing was migrated. Fix this before deploying."
    return 1
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    log "  would migrate $svc (client: $client, db var: ${var:-?})"
    return 0
  fi

  local script
  if [ "$BASELINE" -eq 1 ]; then
    script="mkdir -p node_modules/.prisma/${client}/migrations && cp -a /nexus-migrations/. node_modules/.prisma/${client}/migrations/ && npx prisma migrate resolve --applied 00000000000000_init --schema=node_modules/.prisma/${client}/schema.prisma"
  else
    script="mkdir -p node_modules/.prisma/${client}/migrations && cp -a /nexus-migrations/. node_modules/.prisma/${client}/migrations/ && npx prisma migrate deploy --schema=node_modules/.prisma/${client}/schema.prisma"
  fi

  # Migrations run as the owning role: the application role must never own the
  # tables, or Postgres would let it bypass row-level security.
  local app_url owner_url out rc
  app_url="$(dotenv_value "$var" "$NEXUS_ENV_FILE")"
  # errexit does not reach this assignment: run_one is called as `run_one "$svc"
  # || FAILED=...`, and errexit is suppressed inside a function invoked in a ||
  # list. Without a post-condition here, a refusal inside nexus_owner_url leaves
  # OWNER_URL empty and the migration fails later as a connection error, which is
  # the defect the guard exists to remove.
  owner_url="$(nexus_owner_url "$app_url")" || {
    fail "$svc: could not build the owner URL from $NEXUS_ENV_FILE, so this service was not migrated (the reason is above)"
    return 1
  }

  # The application role must exist before any migration that writes a policy
  # naming it.
  #
  # 20261212170000 in approval-service creates a policy TO nexus_app, and this
  # loop runs before the posture step that creates the role, so on a fresh host
  # the migration died with 'role "nexus_app" does not exist' and the cold start
  # stopped in the migration phase (gate run 49011967135). The file is
  # idempotent and carries no password: it creates the role when it is absent and
  # re-asserts its attributes when it is not, so running it once per service
  # rotates nothing. apply-rls.sh still owns the credential, later, from
  # NEXUS_APP_DB_PASSWORD.
  #
  # The URL the service uses names the compose host (postgres), which resolves
  # inside the migration container and not on the host this loop runs on. The
  # role install is a host psql call, so it goes through the loopback publish the
  # compose file exposes for exactly this purpose - the same address
  # nexus_owner_db_urls builds the deploy's tenant-isolation URLs from, with
  # NEXUS_TARGET_DB_HOST/PORT honoured for a managed target. Getting this wrong
  # made the first version of this fix fail on every service with
  # 'could not translate host name "postgres"'.
  local role_db role_url
  role_db="${app_url##*/}"; role_db="${role_db%%\?*}"
  role_url="$(nexus_owner_url "postgresql://placeholder@${NEXUS_TARGET_DB_HOST:-127.0.0.1}:${NEXUS_TARGET_DB_PORT:-$(dotenv_value NEXUS_PG_HOST_PORT "$NEXUS_ENV_FILE")}/${role_db}")"
  if ! psql "$role_url" -v ON_ERROR_STOP=1 -q \
       -f "$HERE/../../infrastructure/postgres/migrations/20261210120200_app_role.sql" >&2; then
    fail "$svc: could not install the application role before migrating, so this service was not migrated"
    return 1
  fi

  set +e
  out="$(nexus_compose run --rm --no-deps -T \
      -e "$var=$owner_url" \
      -v "$migdir:/nexus-migrations:ro" \
      "$svc" sh -c "$script" 2>&1)"
  rc=$?
  set -e

  if [ "$rc" -eq 0 ]; then
    grep -qE 'No pending migrations|Already in sync' <<< "$out" \
      && ok "$svc: already up to date" \
      || ok "$svc: migrations applied"
    return 0
  fi
  fail "$svc: migration failed"
  printf '%s\n' "$out" | tail -n 12 | sed 's/^/        /' >&2
  return 1
}

# ─── main ───────────────────────────────────────────────────────────────────
[ "$DRY_RUN" -eq 1 ] && step "migration plan (dry run, nothing will change)" || step "database migrations"

running_services="$(nexus_compose ps --status running --services 2>/dev/null)"
grep -qx postgres <<< "$running_services" || {
  if [ "$DRY_RUN" -eq 1 ]; then
    warn "postgres is not running; database checks will be limited to static analysis"
    ensure_databases || true
  else
    die "the postgres service is not running; start the infrastructure first (deploy.sh does this)"
  fi
}

[ "$DRY_RUN" -eq 1 ] || { [ "$CREATE_DBS" -eq 1 ] && ensure_databases || true; }

SERVICES="$(migration_services)"
[ -n "$SERVICES" ] || die "no services with prisma/migrations found in the prod stack"

TOTAL=0
FAILED=""
for svc in $SERVICES; do
  TOTAL=$((TOTAL + 1))
  run_one "$svc" || FAILED="$FAILED $svc"
done

step "migration summary"
printf '  services: %s\n' "$TOTAL"
if [ -n "$FAILED" ]; then
  printf '  failed:  %s\n' "$FAILED" >&2
  die "migrations failed for:$FAILED — the deploy must not continue"
fi
ok "all $TOTAL services migrated"
