#!/usr/bin/env bash
# =============================================================================
# Apply tenant isolation + audit immutability to Nexus service databases.
#
#   scripts/db/apply-rls.sh --posture policies --database postgres://user:pw@host:5432/nexus_crm
#   scripts/db/apply-rls.sh --posture policies --database URL --database URL
#   scripts/db/apply-rls.sh --database URL=policies --database URL=enforced
#   scripts/db/apply-rls.sh --posture-file /etc/nexus/rls-posture.conf --database URL ...
#
# Postures, decided per database:
#   off        install nothing in this database
#   role-only  nexus_app and its grants, and no policies
#   policies   the same, plus a tenant_isolation policy on every tenantId table
#   enforced   the same, plus FORCE ROW LEVEL SECURITY on those tables
#
# A database's posture comes from, first match wins:
#   1. --database URL=POSTURE
#   2. the posture file, one "<posture> <database name>" line per database
#   3. --posture (or NEXUS_RLS_POSTURE), the default for this run
#   4. nothing: this script refuses rather than guessing
#
# --enforce and --role-only are kept as aliases for a default posture of
# enforced and role-only, so an older runbook does not silently mean something
# else.
#
# The relay role. outbox-relay reads and updates OutboxMessage rows belonging to
# every tenant, as one process with no tenant in scope, so RLS on that table
# would make it read zero rows and deliver nothing, with no error. It gets its
# own role, nexus_relay: NOBYPASSRLS, granted SELECT and UPDATE on the outbox
# tables and nothing else, and one permissive policy per outbox table bound to
# that role. There is no second mechanism and no flag to choose one: a code path
# nobody uses is a code path nobody has tested.
#
# Its password is set from NEXUS_RELAY_DB_PASSWORD on every run, the way
# nexus_app's comes from NEXUS_APP_DB_PASSWORD. A role created by a migration has
# no password until something sets one, and a role with no password is a relay
# that cannot log in.
#
# What it does, per database:
#   1. runs the migrations that posture needs, in order, and then every
#      tightening migration in the directory, so the run that installs the
#      cross-tenant flag also removes it (20261211180000_remove_cross_tenant...)
#   2. creates/asserts the non-owner `nexus_app` role and its password
#   3. verifies the result from the catalog and FAILS if it is not what it claims
#
# The application already connects as nexus_app: every service DATABASE_URL in
# docker-compose.yml is built from POSTGRES_APP_USER, and
# scripts/prod/secrets-init.sh writes POSTGRES_APP_USER=nexus_app. This script
# does not switch the application onto the role; it creates the role the
# application has been trying to use, grants it, and installs the policies that
# bind it.
#
# ENABLE ROW LEVEL SECURITY alone already binds a non-owner role. FORCE, which
# enforced adds, only extends the policies to the table OWNER, so on this
# configuration it changes nothing for the application. Do not set enforced
# until every route that reads a tenant table sets app.current_tenant_id inside
# its transaction: without that, every list in the product comes back empty.
# Read docs/security/TENANT-ISOLATION.md before using it.
#
# Exit codes: 0 = applied and verified, 1 = failed (nothing else runs).
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
MIGRATIONS_DIR="$REPO_ROOT/infrastructure/postgres/migrations"
# shellcheck source=scripts/db/posture.sh
. "$HERE/posture.sh"

SKIP_ROLE=0
DRY_RUN=0
DEFAULT_POSTURE="${NEXUS_RLS_POSTURE:-}"
POSTURE_FILE="${NEXUS_RLS_POSTURE_FILE:-}"
DB_URLS=()
DB_POSTURES=()
PASSWORD_FILE="${NEXUS_APP_PASSWORD_FILE:-/tmp/nexus-app-role-password}"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
info() { printf '  %s\n' "$*"; }

usage() {
  # Every comment line after the shebang, however long the header gets: a fixed
  # line range silently truncated the FORCE warning and the exit codes.
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

add_database() {
  local arg="$1" split url explicit
  split="$(posture_split "$arg")" || exit 1
  url="${split%%$'\t'*}"
  explicit="${split#*$'\t'}"
  DB_URLS+=("$url")
  DB_POSTURES+=("$explicit")
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --posture)      [ "$#" -ge 2 ] || die "--posture needs a value"; DEFAULT_POSTURE="$2"; shift 2 ;;
    --posture-file) [ "$#" -ge 2 ] || die "--posture-file needs a path"; POSTURE_FILE="$2"; shift 2 ;;
    --enforce)      DEFAULT_POSTURE=enforced; shift ;;
    --role-only)    DEFAULT_POSTURE=role-only; shift ;;
    --skip-role)    SKIP_ROLE=1; shift ;;
    --dry-run)      DRY_RUN=1; shift ;;
    --database)     [ "$#" -ge 2 ] || die "--database needs a connection URL"; add_database "$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

if [ "${#DB_URLS[@]}" -eq 0 ] && [ -n "${NEXUS_RLS_DATABASES:-}" ]; then
  # shellcheck disable=SC2206
  for _u in ${NEXUS_RLS_DATABASES}; do add_database "$_u"; done
fi
[ "${#DB_URLS[@]}" -gt 0 ] || die "no databases given (--database URL, or NEXUS_RLS_DATABASES)"

if [ -n "$DEFAULT_POSTURE" ] && ! posture_valid "$DEFAULT_POSTURE"; then
  die "--posture must be one of: ${POSTURE_VALUES} (got: $DEFAULT_POSTURE)"
fi
if [ -n "$POSTURE_FILE" ] && [ -f "$POSTURE_FILE" ]; then
  posture_load_file "$POSTURE_FILE" || exit 1
fi
if [ "$SKIP_ROLE" -eq 1 ] && [ "$DEFAULT_POSTURE" = "role-only" ]; then
  die "--role-only installs the application role and --skip-role says not to touch roles; pick one"
fi

# A posture that binds a policy to a role requires that role to exist.
#
# Every tenant_isolation policy this script installs is bound TO nexus_app, so
# --posture policies on a database without that role cannot succeed: the CREATE
# POLICY fails at 'role "nexus_app" does not exist'. --skip-role says not to create
# it. These are not two settings that happen to conflict, they are one setting that
# no longer exists, and a flag called skip-role that quietly created a role would be
# a lie in the shape of a flag - the next person would trust the name.
if [ "$SKIP_ROLE" -eq 1 ] && [ "$DEFAULT_POSTURE" != "off" ]; then
  die "--skip-role with --posture ${DEFAULT_POSTURE}: a posture that binds a policy to nexus_app requires that role to exist, and --skip-role says not to create it. Drop --skip-role, or use --posture off."
fi

command -v psql >/dev/null 2>&1 || die "psql not found"
[ -d "$MIGRATIONS_DIR" ] || die "migrations directory not found: $MIGRATIONS_DIR"
# The relay role is created wherever nexus_app is: the relay connects to this
# database whether or not this run installs policies, so its identity belongs
# with the other role work rather than with a posture.
RELAY_MIGRATIONS=("$MIGRATIONS_DIR"/20261210120300_relay_role.sql "$MIGRATIONS_DIR"/20261210120310_relay_policy.sql)

# WHICH MIGRATIONS RUN, AND WHY IT IS NOT ONE HAND-WRITTEN LIST.
#
# Two phases:
#   INSTALL  ordered and explicit, because these build on each other and the
#            posture decides which of them a database gets.
#   TIGHTEN  discovered: every *_remove_*.sql and *_supersede_*.sql in this
#            directory, sorted by name, appended after INSTALL in every posture.
#            They only take something away, so their order among themselves does
#            not matter, and a new one must not need an edit here to be applied.
#
# The order between the phases is load bearing: 20261210120000 creates the tenant
# policies WITH the cross-tenant disjunct, and 20261211180000 takes it out.
# Reversing them puts the flag back, which is why TIGHTEN always follows INSTALL.
#
# THE GUARD BELOW IS THE POINT. This list used to be hand-written, and the
# migration that removes the cross-tenant flag was missing from it: every deploy
# would have installed the policies and skipped the removal, silently. So any .sql
# in this directory that is in neither phase now aborts the run by name. The next
# migration somebody adds either lands in INSTALL deliberately or is named as a
# tightening and picked up here - it cannot be skipped by being forgotten.
#
# The guard is at this level on purpose: migrations_for runs inside a process
# substitution, where an exit would end the subshell and let the run continue.
# 20261212000000_sweeper_role is COMMON rather than ROLE, and the filename is
# misleading on purpose being read that way: the sweeper role is what makes the
# cross-tenant read happen on a SELECT-only role, and the sweep runs in BOTH
# postures. Under policies it still needs a role that can read across tenants
# without write grants; under role-only that role IS the mechanism. Putting it in
# INSTALL_ROLE would mean a deployment on the policies posture never creates the
# role the sweep needs, which is precisely the failure this guard exists to stop.
# If you are here because the name says role, read this paragraph first.
# The session functions, first and alone. They carry no table dependency, so they
# can run on a schema with no tables - which is what a fresh host has when its
# service migrations run. A service migration that writes its own policy references
# these two functions (approval-service's ApprovalStep policy is the first), so they
# must exist before `prisma migrate deploy`, not after it.
INSTALL_FUNCTIONS=("$MIGRATIONS_DIR"/20261210110000_tenant_functions.sql)
INSTALL_COMMON=("$MIGRATIONS_DIR"/20261210120000_tenant_isolation_rls.sql \
                "$MIGRATIONS_DIR"/20261210120100_audit_log_immutability.sql \
                "$MIGRATIONS_DIR"/20261212000000_sweeper_role.sql \
                "$MIGRATIONS_DIR"/20261212160000_cadence_sweeper_grants.sql \
                "$MIGRATIONS_DIR"/20261212190000_billing_sweeper_grants.sql)
INSTALL_ROLE=("$MIGRATIONS_DIR"/20261210120200_app_role.sql)

TIGHTEN=()
for _tightening in "$MIGRATIONS_DIR"/*_remove_*.sql "$MIGRATIONS_DIR"/*_supersede_*.sql; do
  [ -f "$_tightening" ] && TIGHTEN+=("$_tightening")
done
if [ "${#TIGHTEN[@]}" -gt 1 ]; then
  # sort: the glob order is not guaranteed across shells, and this keeps two
  # tightening migrations in a deterministic order.
  mapfile -t TIGHTEN < <(printf '%s\n' "${TIGHTEN[@]}" | sort)
fi

KNOWN=("${INSTALL_FUNCTIONS[@]}" "${INSTALL_COMMON[@]}" "${INSTALL_ROLE[@]}" "${RELAY_MIGRATIONS[@]}")
[ "${#TIGHTEN[@]}" -gt 0 ] && KNOWN+=("${TIGHTEN[@]}")
for candidate in "$MIGRATIONS_DIR"/*.sql; do
  [ -f "$candidate" ] || continue
  case "$(basename "$candidate")" in
    20250517190000_enable_rls.sql)
      # Legacy: hand-listed tables from before the catalog loop, naming tables
      # that exist only in crm's schema, so it fails on every other database.
      # Exempt by name and on purpose, not by omission.
      continue ;;
  esac
  accounted=0
  for known in "${KNOWN[@]}"; do
    [ "$known" = "$candidate" ] && accounted=1 && break
  done
  [ "$accounted" -eq 1 ] || die "migration not accounted for: $(basename "$candidate") - add it to INSTALL_COMMON or INSTALL_ROLE, or name it *_remove_* / *_supersede_* so it runs as a tightening"
done

# Resolve every posture before touching a database: a database with no posture
# must stop the run, not get skipped halfway through.
RESOLVED=()
NEEDS_ROLE=0
for i in "${!DB_URLS[@]}"; do
  p="$(posture_for "${DB_URLS[$i]}" "${DB_POSTURES[$i]:-}" "$DEFAULT_POSTURE")" || exit 1
  RESOLVED+=("$p")
  case "$p" in
    role-only|policies|enforced) [ "$SKIP_ROLE" -eq 1 ] || NEEDS_ROLE=1 ;;
  esac
done

migrations_for() {
  local posture="$1" list=()
  if [ "$SKIP_ROLE" -eq 0 ]; then
    case "$posture" in
      role-only)
        # The role and its grants, and nothing else. No policies, and no audit
        # trigger: the point of this mode is a working application role with no
        # database-level isolation installed by this run.
        list=("${INSTALL_FUNCTIONS[@]}" "${INSTALL_ROLE[@]}" "${RELAY_MIGRATIONS[@]}")
        ;;
      *)
        # Three orderings are load-bearing here, and they are compatible:
        # FUNCTIONS first, because the isolation migration in COMMON calls
        # nexus_current_tenant() and refuses to run without it (#266);
        # ROLE before COMMON, because that same migration binds every
        # tenant_isolation policy TO nexus_app, so a host that has never been
        # deployed to fails at 'role "nexus_app" does not exist' if the role is
        # installed afterwards; and RELAY last, whose grants only cover tables
        # prisma migrate has already created.
        list=("${INSTALL_FUNCTIONS[@]}" "${INSTALL_ROLE[@]}" "${INSTALL_COMMON[@]}" "${RELAY_MIGRATIONS[@]}")
        ;;
    esac
  else
    list=("${INSTALL_FUNCTIONS[@]}" "${INSTALL_COMMON[@]}")
  fi
  # TIGHTEN runs last in every posture that runs anything, --skip-role included:
  # a tightening skipped in the mode you actually use is a tightening that did not
  # happen, and this run has just installed the flag it removes.
  if [ "${#TIGHTEN[@]}" -gt 0 ]; then
    list+=("${TIGHTEN[@]}")
  fi
  printf '%s\n' "${list[@]}"
}

# Every migration a resolved posture needs must exist before the first database
# is touched, so a typo cannot leave half the fleet at one posture and half at
# another.
for i in "${!DB_URLS[@]}"; do
  while IFS= read -r m; do
    [ -f "$m" ] || die "missing migration: $m (needed for posture ${RESOLVED[$i]})"
  done < <(migrations_for "${RESOLVED[$i]}")
done

generate_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 24 | tr -d '\n/+=' | cut -c1-32
    return
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets,string; a=string.ascii_letters+string.digits; print("".join(secrets.choice(a) for _ in range(32)))'
    return
  fi
  die "need openssl or python3 to generate the nexus_app password (or set NEXUS_APP_DB_PASSWORD)"
}

APP_PASSWORD="${NEXUS_APP_DB_PASSWORD:-}"
# The relay role's password comes from the secret store too, and there is no
# generated fallback: a password this script invented would not be the one the
# relay sends, so the role would exist, be granted, and still fail to log in.
RELAY_PASSWORD="${NEXUS_RELAY_DB_PASSWORD:-}"
if [ "$NEEDS_ROLE" -eq 1 ] && [ -z "$RELAY_PASSWORD" ]; then
  die "NEXUS_RELAY_DB_PASSWORD is empty. nexus_relay would be created with no password, the relay could not log in, and every outbox event would stop. The deploy passes POSTGRES_RELAY_PASSWORD from the environment file; set the same value here."
fi

SWEEPER_PASSWORD="${NEXUS_SWEEPER_DB_PASSWORD:-}"
# Same rule as the relay: no generated fallback. A password this script invented
# would not be the one the sweeper sends, so the role would exist, hold its grants,
# and still fail to log in - and four of the five sweeps fail open, so that would
# be a log line rather than a stopped container.
if [ "$NEEDS_ROLE" -eq 1 ] && [ -z "$SWEEPER_PASSWORD" ]; then
  die "NEXUS_SWEEPER_DB_PASSWORD is empty. nexus_sweeper would be created with no password, so every cross-tenant sweep would fail to authenticate: billing's renewal/dunning poller, blueprint's SLA poller, comm's two pollers and approval's escalation worker fail open and only log, and cadence's step runner logs the same way. The deploy passes POSTGRES_SWEEPER_PASSWORD from the environment file; set the same value here."
fi

if [ "$NEEDS_ROLE" -eq 1 ] && [ -z "$APP_PASSWORD" ]; then
  APP_PASSWORD="$(generate_password)"
  ( umask 077; printf '%s' "$APP_PASSWORD" > "$PASSWORD_FILE" )
  info "generated a password for nexus_app and wrote it to $PASSWORD_FILE (mode 0600)."
  info "put it in the secret store and point DATABASE_URL at nexus_app; do not commit it."
fi

psql_run() {
  local url="$1"; shift
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  [dry-run] psql %s\n' "$*"
    return 0
  fi
  PGOPTIONS="-c nexus.force_rls=${FORCE_FLAG}" psql "$url" -v ON_ERROR_STOP=1 -q "$@"
}

# verify_database URL POSTURE
verify_database() {
  local url="$1" posture="$2"
  local report
  report="$(PGOPTIONS="-c nexus.force_rls=${FORCE_FLAG}" psql "$url" -v ON_ERROR_STOP=1 -tAq -F'|' -c "
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname = 'public'
        AND EXISTS (SELECT 1 FROM information_schema.columns col
                    WHERE col.table_schema = 'public' AND col.table_name = c.relname
                      AND col.column_name = 'tenantId')
    )
    SELECT
      (SELECT count(*) FROM tenant_tables),
      (SELECT count(*) FROM tenant_tables WHERE relrowsecurity),
      (SELECT count(*) FROM tenant_tables WHERE relforcerowsecurity),
      (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND policyname = 'tenant_isolation'),
      (SELECT count(*) FROM pg_trigger WHERE tgname = 'nexus_audit_append_only' AND NOT tgisinternal),
      coalesce((SELECT (rolsuper OR rolbypassrls)::text FROM pg_roles WHERE rolname = 'nexus_app'), 'missing'),
      (SELECT count(*) FROM pg_policies
        WHERE coalesce(qual, '') || coalesce(with_check, '') LIKE '%nexus_cross_tenant%'),
      (SELECT count(*) FROM pg_proc WHERE proname = 'nexus_cross_tenant'),
      -- The end state, not the intermediate one. A tightening migration runs last
      -- and can undo a binding: 20261211180000 recreated every tenant_isolation
      -- policy without a TO clause, so every deploy ended with them granted to
      -- PUBLIC while the guard, which ran earlier, saw nexus_app. These two counts
      -- are read after everything has run, which is the only read that would have
      -- caught it.
      (SELECT count(*) FROM pg_policies
        WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
          AND NOT ('nexus_app' = ANY(roles))),
      (SELECT count(*) FROM pg_policies
        WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
          AND 'public' = ANY(roles)),
      -- Coverage is a set question, not a count question. Child tables (cadence's
      -- CadenceStep, document's DocumentVersion, planning's ForecastReview) carry a
      -- tenant_isolation policy and no tenantId column, because they match through
      -- their parent. Comparing the policy count to the tenantId-table count called
      -- those an excess; what actually matters is that no tenant-scoped table is
      -- without a policy.
      (SELECT count(*) FROM tenant_tables tt
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_policies p
           WHERE p.schemaname = 'public' AND p.tablename = tt.relname
             AND p.policyname = 'tenant_isolation'))
  ")" || die "verification query failed on $url"

  local tenant_tables enabled forced policies triggers app_unsafe hatches functions unbound public_bound uncovered
  IFS='|' read -r tenant_tables enabled forced policies triggers app_unsafe hatches functions unbound public_bound uncovered <<<"$report"
  info "posture ${posture}: tenant-scoped tables: ${tenant_tables}, policies: ${policies}, RLS enabled: ${enabled}, forced: ${forced}"
  info "audit append-only triggers: ${triggers}, nexus_app privileged: ${app_unsafe}"
  info "policies reading the cross-tenant flag: ${hatches}, nexus_cross_tenant() definitions: ${functions}"
  info "tenant_isolation policies: ${policies} for ${tenant_tables} tenant-scoped tables (${uncovered} uncovered)"
  info "tenant_isolation bound to nexus_app: $((policies - unbound))/${policies}, granted to PUBLIC: ${public_bound}"

  # Asserted in every posture this run installs anything for, including
  # role-only and --skip-role: this run ends with no policy reading the
  # cross-tenant flag and no function for it to read.
  [ "${hatches}" -eq 0 ] || die "${hatches} policy/policies still read nexus_cross_tenant(); the escape hatch was not removed"

  # The end state of the binding, read after the tightening migrations have run.
  # A policy granted to PUBLIC applies to every role in the database, including the
  # sweeper, so it is the opposite of the role-bound grant the sweeper migration
  # insists on - and it is what the last migration in the order used to leave
  # behind while every intermediate check passed.
  [ "${unbound}" -eq 0 ] || die "${unbound} tenant_isolation polic(ies) are not granted to nexus_app; the role binding was undone"
  [ "${public_bound}" -eq 0 ] || die "${public_bound} tenant_isolation polic(ies) are granted to PUBLIC; that reaches every role in the database, not just the application"
  [ "${functions}" -eq 0 ] || die "nexus_cross_tenant() still exists in this database; the escape hatch was not removed"

  if [ "$SKIP_ROLE" -eq 0 ] && [ "$app_unsafe" != "false" ]; then
    die "nexus_app is missing, SUPERUSER, or BYPASSRLS (${app_unsafe}) — the services authenticate as it and RLS would not apply"
  fi

  # The relay role: the only identity that may read across tenants, and only on
  # the outbox. Asserted from the catalog rather than trusted to the migration
  # that wrote it, because this is the role a mistake here would open up.
  if [ "$SKIP_ROLE" -eq 0 ]; then
    relay_report="$(psql "$url" -v ON_ERROR_STOP=1 -tAq -F'|' -c "
      WITH r AS (SELECT rolsuper, rolbypassrls, oid FROM pg_roles WHERE rolname = 'nexus_relay')
      SELECT coalesce((SELECT rolsuper::text FROM r), 'missing'),
             coalesce((SELECT rolbypassrls::text FROM r), 'missing'),
             (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relowner = (SELECT oid FROM r)),
             (SELECT count(*) FROM information_schema.role_table_grants g
               WHERE g.grantee = 'nexus_relay' AND g.table_schema = 'public'
                 AND g.table_name <> 'OutboxMessage'),
             (SELECT count(*) FROM pg_policies
               WHERE schemaname = 'public' AND tablename = 'OutboxMessage' AND policyname = 'nexus_relay_outbox'),
             (to_regclass('public.\"OutboxMessage\"') IS NOT NULL)::text
    ")" || die "relay role query failed on $url"
    IFS='|' read -r relay_super relay_bypass relay_owns relay_stray relay_policy has_outbox <<<"$relay_report"

    [ "$relay_super" != "missing" ] || die "nexus_relay is missing; the relay has no identity of its own in this database"
    [ "$relay_super" = "false" ] || die "nexus_relay is SUPERUSER; a superuser bypasses every policy in every database it can reach"
    [ "${relay_owns:-0}" -eq 0 ] || die "nexus_relay owns ${relay_owns} table(s); it must own nothing"
    [ "${relay_stray:-0}" -eq 0 ] || die "nexus_relay holds privileges on ${relay_stray} table(s) that are not the outbox; the grant is SELECT and UPDATE on the outbox tables only"
    [ "$relay_bypass" = "false" ] || die "nexus_relay has BYPASSRLS; its cross-tenant access is meant to be a policy on the outbox tables, which is narrower and needs no superuser"
    if [ "$has_outbox" = "true" ]; then
      [ "${relay_policy:-0}" -eq 1 ] || die "\"OutboxMessage\" carries no nexus_relay_outbox policy, so the relay reads zero rows and delivers nothing, silently"
    fi
    info "relay role: nexus_relay exists, NOBYPASSRLS, owns nothing, outbox privileges only, relay policy present"
  fi
  case "$posture" in
    role-only)
      # Nothing about policy coverage is asserted here, because this run
      # installs none. The role facts above are the whole contract.
      info "role-only: ${tenant_tables} tenant-scoped table(s) exist, ${policies} tenant_isolation polic(ies) present (not installed by this run)"
      info "OK (role only)"
      ;;
    policies|enforced)
      [ "${tenant_tables}" -gt 0 ] || die "no tenant-scoped tables found in public schema (wrong database?)"
      # Every tenant-scoped table has a policy. Extra policies on child tables are
      # expected and are not a mismatch: they cover rows that inherit their tenant
      # through a parent, which is a different question with a different predicate.
      [ "${uncovered}" -eq 0 ] || die "${uncovered} tenant-scoped table(s) carry no tenant_isolation policy"
      [ "${enabled}" -eq "${tenant_tables}" ] || die "RLS not enabled on all ${tenant_tables} tenant tables"
      if [ "$posture" = "enforced" ]; then
        [ "${forced}" -eq "${tenant_tables}" ] || die "posture enforced says FORCE on every tenant table, but only ${forced}/${tenant_tables} are forced"
      fi
      info "OK (${posture})"
      ;;
    *) die "verify_database: unhandled posture ${posture}" ;;
  esac
}

for i in "${!DB_URLS[@]}"; do
  db_url="${DB_URLS[$i]}"
  posture="${RESOLVED[$i]}"
  case "$posture" in
    off)
      printf 'skipping %s: posture off installs nothing\n' "${db_url%%\?*}"
      continue
      ;;
  esac

  FORCE_FLAG=off
  [ "$posture" = "enforced" ] && FORCE_FLAG=on

  printf 'applying %s to %s (posture=%s)\n' "tenant isolation" "${db_url%%\?*}" "$posture"
  while IFS= read -r migration; do
    info "$(basename "$migration")"
    psql_run "$db_url" -f "$migration"
  done < <(migrations_for "$posture")

  if [ "$SKIP_ROLE" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
    escaped_password="${APP_PASSWORD//\'/\'\'}"
    psql_run "$db_url" -c "ALTER ROLE nexus_app PASSWORD '${escaped_password}'" >/dev/null
    info "nexus_app password set from the secret source"
    escaped_relay_password="${RELAY_PASSWORD//\'/\'\'}"
    psql_run "$db_url" -c "ALTER ROLE nexus_relay PASSWORD '${escaped_relay_password}'" >/dev/null
    info "nexus_relay password set from the secret source"
    # The sweeper role is created by a COMMON migration, so it exists under both
    # postures; it has no password until this line runs. Guarded on a non-empty
    # value: with every database at posture 'off' the migrations install nothing,
    # so the role may not exist and an ALTER would fail the whole run.
    if [ -n "$SWEEPER_PASSWORD" ]; then
      escaped_sweeper_password="${SWEEPER_PASSWORD//\'/\'\'}"
      psql_run "$db_url" -c "ALTER ROLE nexus_sweeper PASSWORD '${escaped_sweeper_password}'" >/dev/null
      info "nexus_sweeper password set from the secret source"
    fi
  fi

  if [ "$DRY_RUN" -eq 0 ]; then
    verify_database "$db_url" "$posture"
  fi
done

printf 'done.\n'
ANY_ENFORCED=0
ANY_POLICIES=0
for p in "${RESOLVED[@]}"; do
  [ "$p" = "enforced" ] && ANY_ENFORCED=1
  [ "$p" = "policies" ] && ANY_POLICIES=1
done
if [ "$ANY_ENFORCED" -eq 0 ] && [ "$ANY_POLICIES" -eq 1 ]; then
  printf 'NOTE: policies are installed and RLS is NOT forced. The application connects as nexus_app, a non-owner\n'
  printf '      role, so ENABLE alone already binds it: every route that does not set app.current_tenant_id inside\n'
  printf '      its transaction reads zero rows and has its writes rejected. FORCE only extends the policies to\n'
  printf '      the table owner, which the application is not. See docs/security/TENANT-ISOLATION.md.\n'
fi
