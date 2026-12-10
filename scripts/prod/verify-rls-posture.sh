#!/usr/bin/env bash
# =============================================================================
# Reconcile the installed tenant-isolation state against the posture the deploy
# was told to install. Read-only. Runs after migrations and after the security
# step, before the application starts.
#
#   scripts/prod/verify-rls-posture.sh --posture role-only --database <owner-url> ...
#
# Postures:
#   off        the deploy installed nothing. The only tenant_isolation policies
#              that may be present are the ones service migrations create.
#   role-only  the application role must exist and be usable; still no policies
#              beyond those service-migration tables.
#   policies   every table with a tenantId column must have RLS enabled and a
#              tenant_isolation policy.
#   enforced   the same, and every one of them FORCE'd.
#
# Asserted in every posture, per database:
#   1. the application role exists, is NOSUPERUSER NOBYPASSRLS, owns no table,
#      and can log in with the password the services use;
#   2. the tables carrying a tenant_isolation policy are exactly the ones the
#      declared posture explains, printed by name;
#   3. the counts it compared are printed, so "RLS off" is a statement about
#      named tables instead of an absence.
#
# The login test connects to the owner URL's host as the application role, which
# proves the role, the password, CONNECT and the schema grants. It does not
# prove pgbouncer's own userlist; the pgbouncer container writes that at start
# from the same two environment variables.
#
# Exit: 0 the catalog matches the posture, 1 it does not (the deploy must stop).
# =============================================================================
set -euo pipefail

POSTURE=""
APP_USER="nexus_app"
APP_PASSWORD="${NEXUS_APP_DB_PASSWORD:-}"
DATABASES=()

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
info() { printf '    %s\n' "$*"; }
bad() { printf '    MISMATCH: %s\n' "$*" >&2; }

usage() { sed -n '2,38p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --posture)      [ "$#" -ge 2 ] || die "--posture needs a value"; POSTURE="$2"; shift 2 ;;
    --app-user)     [ "$#" -ge 2 ] || die "--app-user needs a value"; APP_USER="$2"; shift 2 ;;
    --app-password) [ "$#" -ge 2 ] || die "--app-password needs a value"; APP_PASSWORD="$2"; shift 2 ;;
    --database)     [ "$#" -ge 2 ] || die "--database needs a connection URL"; DATABASES+=("$2"); shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

case "$POSTURE" in
  off|role-only|policies|enforced) ;;
  "") die "--posture is required (off, role-only, policies, enforced)" ;;
  *) die "--posture must be one of: off, role-only, policies, enforced (got: $POSTURE)" ;;
esac
[ "${#DATABASES[@]}" -gt 0 ] || die "no databases given (--database URL, repeatable)"
command -v psql >/dev/null 2>&1 || die "psql not found"

# Tables whose tenant_isolation policy comes from a SERVICE migration, not from
# this deploy's security step. They are present in every posture, because
# `prisma migrate deploy` applies them under no flag at all:
# services/ticket-service/prisma/migrations/20261211090000_service_depth.
# A name appearing in a database that is not on this list means a service
# migration started enforcing RLS. That is a deliberate change: add it here and
# to the per-service table in docs/runbooks/PRODUCTION_DEPLOY.md in the same
# commit, so the posture statement stays true.
SERVICE_MIGRATION_POLICY_TABLES="CsatSurvey RoutingRule SupportQueue TicketArticle"

FAILURES=0

for url in "${DATABASES[@]}"; do
  printf '  database %s\n' "$(printf '%s' "$url" | sed -E 's#^[a-z]+://[^/@]*@#***@#')"

  role_state="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
    SELECT CASE WHEN r.rolname IS NULL THEN 'missing'
                WHEN r.rolsuper THEN 'superuser'
                WHEN r.rolbypassrls THEN 'bypassrls'
                WHEN NOT r.rolcanlogin THEN 'nologin'
                ELSE 'ok' END
    FROM (SELECT 1 AS one) AS _ LEFT JOIN pg_roles r ON r.rolname = '${APP_USER}'")" \
    || { bad "could not read the catalog"; FAILURES=$((FAILURES + 1)); continue; }

  if [ "$role_state" = "ok" ]; then
    info "role ${APP_USER}: exists, can log in, no SUPERUSER, no BYPASSRLS"
  else
    bad "role ${APP_USER} is ${role_state}; every service connects as this role"
    FAILURES=$((FAILURES + 1))
  fi

  owned="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
    SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = '${APP_USER}')")"
  if [ "${owned:-0}" -eq 0 ]; then
    info "owns no table"
  else
    bad "owns ${owned} table(s); a table owner is not bound by its own policies unless they are FORCE'd"
    FAILURES=$((FAILURES + 1))
  fi

  # Login test: the same credential the services carry, against the same server.
  # CONNECT is granted to PUBLIC by default, so a successful login proves the
  # role and its password, not the per-database grants; the read below proves
  # those, because the role owns nothing and can only read through a GRANT.
  url_no_pw="$(printf '%s' "$url" | sed -E 's#^([a-z]+://)[^/@]*@#\1#')"
  if PGPASSWORD="$APP_PASSWORD" psql "$url_no_pw" -U "$APP_USER" -X -q -A -t -c 'SELECT 1' >/dev/null 2>&1; then
    info "login as ${APP_USER}: ok"
    first_table="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM information_schema.columns col
                    WHERE col.table_schema = 'public' AND col.table_name = c.relname
                      AND col.column_name = 'tenantId')
      ORDER BY 1 LIMIT 1")"
    if [ -n "$first_table" ]; then
      # No tenant is bound here, so a policied table answers 0 rows. What this
      # proves is that the statement ran at all: no GRANT, no table.
      if PGPASSWORD="$APP_PASSWORD" psql "$url_no_pw" -U "$APP_USER" -X -q -A -t \
           -c "SELECT count(*) FROM \"${first_table}\"" >/dev/null 2>&1; then
        info "read \"${first_table}\" as ${APP_USER}: ok (schema grants present)"
      else
        bad "cannot read \"${first_table}\" as ${APP_USER}: the GRANTs are missing, so the service would fail on its first query"
        FAILURES=$((FAILURES + 1))
      fi
    fi
  else
    bad "cannot log in as ${APP_USER} with POSTGRES_APP_PASSWORD; the services cannot either"
    FAILURES=$((FAILURES + 1))
  fi

  # Counts plus the names that are missing, because "5 of 11" does not tell the
  # person reading this at 2am which migration to look at.
  IFS='|' read -r tenant_tables enabled forced missing_policy missing_rls missing_force <<EOF
$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -F'|' -c "
  WITH t AS (
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND EXISTS (SELECT 1 FROM information_schema.columns col
                  WHERE col.table_schema = 'public' AND col.table_name = c.relname
                    AND col.column_name = 'tenantId')
  ), p AS (
    SELECT tablename FROM pg_policies
    WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
  )
  SELECT (SELECT count(*) FROM t),
         (SELECT count(*) FROM t WHERE relrowsecurity),
         (SELECT count(*) FROM t WHERE relforcerowsecurity),
         coalesce((SELECT string_agg(relname, ', ' ORDER BY relname) FROM t
                   WHERE relname NOT IN (SELECT tablename FROM p)), ''),
         coalesce((SELECT string_agg(relname, ', ' ORDER BY relname) FROM t
                   WHERE NOT relrowsecurity), ''),
         coalesce((SELECT string_agg(relname, ', ' ORDER BY relname) FROM t
                   WHERE NOT relforcerowsecurity), '')")
EOF
  policied="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
    SELECT tablename FROM pg_policies
    WHERE schemaname = 'public' AND policyname = 'tenant_isolation' ORDER BY 1")"
  policied_count=0
  [ -n "$policied" ] && policied_count="$(printf '%s\n' "$policied" | grep -c .)"

  info "tenantId tables: ${tenant_tables:-0}, RLS enabled: ${enabled:-0}, forced: ${forced:-0}, tenant_isolation policies: ${policied_count}"
  [ "$policied_count" -gt 0 ] && info "policied tables: $(printf '%s' "$policied" | tr '\n' ' ')"

  case "$POSTURE" in
    off|role-only)
      unexpected=""
      for t in $policied; do
        case " $SERVICE_MIGRATION_POLICY_TABLES " in
          *" $t "*) ;;
          *) unexpected="$unexpected $t" ;;
        esac
      done
      if [ -n "$unexpected" ]; then
        bad "posture ${POSTURE} installs no policies, but these tables carry one:$unexpected"
        bad "either the security step ran when it should not have, or a migration started enforcing RLS; decide which, do not leave it implicit"
        FAILURES=$((FAILURES + 1))
      else
        info "posture ${POSTURE}: no policies beyond the service-migration tables (${SERVICE_MIGRATION_POLICY_TABLES// /, })"
      fi
      ;;
    policies|enforced)
      if [ -n "$missing_policy" ]; then
        bad "posture ${POSTURE} says every tenantId table carries a tenant_isolation policy."
        bad "  ${policied_count} of ${tenant_tables:-0} do. These have none: ${missing_policy}"
        bad "  fix: run scripts/db/apply-rls.sh against this database (no --role-only), or change the declared posture"
        FAILURES=$((FAILURES + 1))
      fi
      if [ -n "$missing_rls" ]; then
        bad "these tables carry a tenant policy but RLS is not enabled on them, so the policy does nothing: ${missing_rls}"
        bad "  fix: the same apply-rls.sh run enables RLS on every tenantId table"
        FAILURES=$((FAILURES + 1))
      fi
      if [ "$POSTURE" = "enforced" ] && [ -n "$missing_force" ]; then
        bad "posture enforced says FORCE on every tenantId table. These are not forced, so their owner bypasses them: ${missing_force}"
        bad "  fix: re-run scripts/db/apply-rls.sh --enforce against this database"
        FAILURES=$((FAILURES + 1))
      fi
      if [ -z "$missing_policy" ] && [ -z "$missing_rls" ] &&
         { [ "$POSTURE" != "enforced" ] || [ -z "$missing_force" ]; }; then
        if [ "$POSTURE" = "enforced" ]; then
          info "posture enforced: all ${tenant_tables:-0} tenantId tables are policied, RLS-enabled and forced"
        else
          info "posture policies: all ${tenant_tables:-0} tenantId tables are policied and RLS-enabled"
        fi
      fi
      ;;
  esac
done

if [ "$FAILURES" -gt 0 ]; then
  printf '\n%d check(s) failed: the installed state does not match posture %s.\n' "$FAILURES" "$POSTURE" >&2
  exit 1
fi
printf '\ninstalled state matches posture %s on %d database(s).\n' "$POSTURE" "${#DATABASES[@]}"
