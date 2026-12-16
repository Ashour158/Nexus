#!/usr/bin/env bash
# =============================================================================
# Reconcile the installed tenant-isolation state against the posture each
# database was told to install. Read-only. Runs after migrations and after the
# security step, before the application starts.
#
#   scripts/prod/verify-rls-posture.sh --posture role-only --database <url> ...
#   scripts/prod/verify-rls-posture.sh --posture-file /etc/nexus/rls-posture.conf \
#        --posture policies --database <url> --database <url>=enforced
#
# Postures, decided per database:
#   off        this deploy installed nothing here. The only tenant_isolation
#              policies that may be present are the ones service migrations
#              create, and the application role is only expected to exist if an
#              earlier run created it.
#   role-only  the application role must exist and be usable; still no policies
#              beyond those service-migration tables.
#   policies   every table with a tenantId column must have RLS enabled and a
#              tenant_isolation policy.
#   enforced   the same, and every one of them FORCE'd.
#
# A database's posture comes from --database URL=POSTURE, then the posture file
# ("<posture> <database name>" per line), then --posture. With none of the three
# this script refuses rather than guessing.
#
# Asserted per database:
#   1. the application role exists, is NOSUPERUSER NOBYPASSRLS, owns no table,
#      and can log in with the password the services use;
#   2. the tables carrying a tenant_isolation policy are exactly the ones the
#      declared posture explains, printed by name, and no policy body reads
#      nexus_cross_tenant() - the cross-tenant disjunct that 20261210120000
#      installs and 20261211180000 removes in the same run;
#   3. the counts it compared are printed, so "RLS off" is a statement about
#      named tables instead of an absence;
#   4. under the postures that install them, the cross-tenant sweeper's declared
#      table privileges exist, proved with has_table_privilege as the sweeps
#      themselves prove them at startup. A role that can log in and read nothing
#      is a mismatch here rather than five workers that only log it.
#
# The login test connects to the owner URL's host as the application role, which
# proves the role, the password, CONNECT and the schema grants. It does not
# prove pgbouncer's own userlist; the pgbouncer container writes that at start
# from the same two environment variables.
#
# Exit: 0 the catalog matches the posture, 1 it does not (the deploy must stop).
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/db/posture.sh
. "$HERE/../db/posture.sh"

DEFAULT_POSTURE=""
POSTURE_FILE=""
APP_USER="nexus_app"
APP_PASSWORD="${NEXUS_APP_DB_PASSWORD:-}"
RELAY_USER="nexus_relay"
SWEEPER_USER="nexus_sweeper"
RELAY_PASSWORD="${NEXUS_RELAY_DB_PASSWORD:-}"
SWEEPER_PASSWORD="${NEXUS_SWEEPER_DB_PASSWORD:-}"
DB_URLS=()
DB_POSTURES=()

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
info() { printf '    %s\n' "$*"; }
bad() { printf '    MISMATCH: %s\n' "$*" >&2; }

usage() { sed -n '2,49p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

add_database() {
  local split
  split="$(posture_split "$1")" || exit 1
  DB_URLS+=("${split%%$'\t'*}")
  DB_POSTURES+=("${split#*$'\t'}")
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --posture)      [ "$#" -ge 2 ] || die "--posture needs a value"; DEFAULT_POSTURE="$2"; shift 2 ;;
    --posture-file) [ "$#" -ge 2 ] || die "--posture-file needs a path"; POSTURE_FILE="$2"; shift 2 ;;
    --app-user)     [ "$#" -ge 2 ] || die "--app-user needs a value"; APP_USER="$2"; shift 2 ;;
    --app-password) [ "$#" -ge 2 ] || die "--app-password needs a value"; APP_PASSWORD="$2"; shift 2 ;;
    --relay-user)   [ "$#" -ge 2 ] || die "--relay-user needs a value"; RELAY_USER="$2"; shift 2 ;;
    --relay-password) [ "$#" -ge 2 ] || die "--relay-password needs a value"; RELAY_PASSWORD="$2"; shift 2 ;;
    --sweeper-password) [ "$#" -ge 2 ] || die "--sweeper-password needs a value"; SWEEPER_PASSWORD="$2"; shift 2 ;;
    --database)     [ "$#" -ge 2 ] || die "--database needs a connection URL"; add_database "$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

if [ -n "$DEFAULT_POSTURE" ] && ! posture_valid "$DEFAULT_POSTURE"; then
  die "--posture must be one of: ${POSTURE_VALUES} (got: $DEFAULT_POSTURE)"
fi
if [ -n "$POSTURE_FILE" ] && [ -f "$POSTURE_FILE" ]; then
  posture_load_file "$POSTURE_FILE" || exit 1
fi
[ "${#DB_URLS[@]}" -gt 0 ] || die "no databases given (--database URL, repeatable)"
command -v psql >/dev/null 2>&1 || die "psql not found"

RESOLVED=()
for i in "${!DB_URLS[@]}"; do
  RESOLVED+=("$(posture_for "${DB_URLS[$i]}" "${DB_POSTURES[$i]:-}" "$DEFAULT_POSTURE")") || exit 1
done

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

for i in "${!DB_URLS[@]}"; do
  url="${DB_URLS[$i]}"
  POSTURE="${RESOLVED[$i]}"
  printf '  database %s (posture %s)\n' \
    "$(printf '%s' "$url" | sed -E 's#^([a-z]+://)[^/@]*@#\1***@#')" "$POSTURE"

  role_state="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
    SELECT CASE WHEN r.rolname IS NULL THEN 'missing'
                WHEN r.rolsuper THEN 'superuser'
                WHEN r.rolbypassrls THEN 'bypassrls'
                WHEN NOT r.rolcanlogin THEN 'nologin'
                ELSE 'ok' END
    FROM (SELECT 1 AS one) AS _ LEFT JOIN pg_roles r ON r.rolname = '${APP_USER}'")" \
    || { bad "could not read the catalog"; FAILURES=$((FAILURES + 1)); continue; }

  if [ "$POSTURE" = "off" ] && [ "$role_state" = "missing" ]; then
    # Not a policy failure: it is the reason a fresh host cannot run at off.
    # Every service's DATABASE_URL is built from POSTGRES_APP_USER, so a
    # database this deploy installed nothing in has no application role for the
    # service to connect with.
    bad "posture off installs no role, and ${APP_USER} does not exist in this database."
    bad "  the services authenticate as ${APP_USER}, so a deploy at off cannot start against it."
    bad "  raise this database to role-only (posture file: \"role-only $(db_name_from_url "$url")\") or leave the host alone"
    FAILURES=$((FAILURES + 1))
  elif [ "$role_state" = "ok" ]; then
    if [ "$POSTURE" = "off" ]; then
      info "role ${APP_USER}: exists from an earlier run; posture off installs nothing, so no policies are expected here"
    else
      info "role ${APP_USER}: exists, can log in, no SUPERUSER, no BYPASSRLS"
    fi
  else
    bad "role ${APP_USER} is ${role_state}; every service connects as this role"
    FAILURES=$((FAILURES + 1))
  fi

  # off makes no claim about this database: the deploy installed nothing here,
  # so it cannot promise the grants are in place either. What it still asserts
  # is that no privileged role is sitting in the catalog and that no policy is
  # installed that the posture does not explain. role-only is the posture for
  # "the role and its grants, and no policies".
  if [ "$role_state" = "ok" ] && [ "$POSTURE" != "off" ]; then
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
        #
        # Two different faults make that read fail, and guessing between them
        # costs more than the fault itself: a missing GRANT, or a policy on the
        # table whose expression cannot be evaluated (a function it names that is
        # no longer there, a setting of the wrong type). So the error Postgres
        # gave is printed and both causes are named. This said "the GRANTs are
        # missing" and nothing else, which would have sent whoever read it to the
        # wrong file.
        if read_err="$(PGPASSWORD="$APP_PASSWORD" psql "$url_no_pw" -U "$APP_USER" -X -q -A -t \
             -c "SELECT count(*) FROM \"${first_table}\"" 2>&1 >/dev/null)"; then
          info "read \"${first_table}\" as ${APP_USER}: ok (schema grants present)"
        else
          bad "cannot read \"${first_table}\" as ${APP_USER}: ${read_err:-psql failed without a message}"
          bad "  the cause is either a missing GRANT on that table or a policy on it whose expression cannot be evaluated"
          bad "  (a function it names that no longer exists, a setting of the wrong type). Either way the service"
          bad "  fails on its first query against this table."
          FAILURES=$((FAILURES + 1))
        fi
      fi
    else
      bad "cannot log in as ${APP_USER} with POSTGRES_APP_PASSWORD; the services cannot either"
      FAILURES=$((FAILURES + 1))
    fi
  fi

  # The sweeper's identity, proved the only way it can be: by logging in. The
  # role is created by a migration and has no password until apply-rls sets one.
  # As of 2026-12-16 no service connects as this role - every sweep is a tenant walk
  # on the application role - so this check no longer guards a live reader. It stays
  # because the role and POSTGRES_SWEEPER_PASSWORD are still part of the deploy, and a
  # deploy that demands a credential it cannot prove is the state to catch; when the
  # role itself goes, this block goes with it rather than failing a deploy over a
  # credential nothing issues. The grants are asserted separately, below, because
  # logging in and being able to read are two different facts.
  if [ "$POSTURE" != "off" ]; then
    if [ -n "$SWEEPER_PASSWORD" ]; then
      url_no_pw_sweeper="$(printf '%s' "$url" | sed -E 's#^([a-z]+://)[^/@]*@#\1#')"
      # -U is the whole check, not decoration. The URL above has its userinfo
      # stripped, so without it psql connects as whoever runs this script, and
      # the comparison below can never match. This line had no -U from the day
      # it was written and had never once executed, because the block was
      # skipped whenever the password was empty - which it was on every host
      # until the deploy started passing the dotenv's value. The sixth deploy
      # drill was the first thing that ever ran it, and it failed on all 29
      # databases for this reason.
      if sweeper_who="$(PGPASSWORD="$SWEEPER_PASSWORD" psql "$url_no_pw_sweeper" -U "$SWEEPER_USER" -X -q -A -t -c 'SELECT current_user' 2>/dev/null)" \
         && [ "$sweeper_who" = "$SWEEPER_USER" ]; then
        info "${SWEEPER_USER} logs in with POSTGRES_SWEEPER_PASSWORD"
      else
        bad "cannot log in as ${SWEEPER_USER} with POSTGRES_SWEEPER_PASSWORD; every cross-tenant sweep fails at authentication, and all five only log it"
        FAILURES=$((FAILURES + 1))
      fi
    else
      # A silent skip here would be this gate reporting success on input it never
      # saw, in the one place whose job is to catch the posture being wrong. If
      # the credential is absent, say so and fail: posture ${POSTURE} installs the
      # role, so a host without the password is a host whose five cross-tenant
      # sweeps cannot authenticate, and they only log it.
      bad "the ${SWEEPER_USER} role was not verified: NEXUS_SWEEPER_DB_PASSWORD is empty, so this gate had no credential to log in with"
      bad "  posture ${POSTURE} installs that role, and billing, blueprint, comm, approval and cadence all authenticate as it and only log the failure"
      bad "  set POSTGRES_SWEEPER_PASSWORD in the environment file (scripts/prod/secrets-init.sh generates one) and re-run the deploy"
      FAILURES=$((FAILURES + 1))
    fi
  fi

  # The sweeper's grants, under the two postures that install them. The list is
  # the declared surface in
  # infrastructure/postgres/migrations/20261212000010_sweeper_table_grants.sql,
  # which is an INSTALL_COMMON entry and therefore absent under role-only and off.
  # The drift guard at the end fails when that migration names a table this copy
  # does not, so a new grant cannot quietly go unverified.
  if [ "$POSTURE" = "policies" ] || [ "$POSTURE" = "enforced" ]; then
    sweeper_rows="$(psql "$url" -X -q -A -t -F'|' -v ON_ERROR_STOP=1 -c "
      WITH declared(tbl, col, priv) AS (VALUES
        ('BlueprintRecordState', NULL, 'SELECT'),
        ('BlueprintTransition',   NULL, 'SELECT'),
        ('ApprovalRequest',       NULL, 'SELECT'),
        ('ApprovalStep',          NULL, 'SELECT'),
        ('CommOutbox',            NULL, 'SELECT'),
        ('SequenceEnrollment',    NULL, 'SELECT'),
        ('BlueprintRecordState', 'slaBreached',   'UPDATE'),
        ('BlueprintRecordState', 'slaBreachedAt', 'UPDATE'),
        ('BlueprintRecordState', 'updatedAt',     'UPDATE'),
        ('ApprovalRequest',      'status',        'UPDATE'),
        ('ApprovalRequest',      'updatedAt',     'UPDATE'),
        ('ApprovalStep',         'status',        'UPDATE')
      )
      SELECT tbl, coalesce(col, '*'), priv,
             CASE WHEN col IS NULL
                  THEN has_table_privilege('${SWEEPER_USER}', format('public.%I', tbl), priv)
                  ELSE has_column_privilege('${SWEEPER_USER}', format('public.%I', tbl), col, priv)
             END
        FROM declared
       WHERE to_regclass(format('public.%I', tbl)) IS NOT NULL
    ")" || die "the sweeper privilege query failed on this database"

    if [ -z "$sweeper_rows" ]; then
      info "no table from the sweeper's declared surface exists in this database"
    else
      sweeper_missing="$(printf '%s\n' "$sweeper_rows" | awk -F'|' '$4 != "t" { print $1 ":" $2 ":" $3 }' | tr '\n' ' ')"
      sweeper_held="$(printf '%s\n' "$sweeper_rows" | awk -F'|' '$4 == "t"' | grep -c . || true)"
      if [ "${sweeper_held:-0}" -eq 0 ]; then
        bad "${SWEEPER_USER} exists on this database and holds none of its declared privileges, so every cross-tenant sweep fails has_table_privilege at startup and only logs it"
        FAILURES=$((FAILURES + 1))
      elif [ -n "$sweeper_missing" ]; then
        bad "${SWEEPER_USER} is missing declared privileges: ${sweeper_missing}"
        bad "  each sweep asserts its own list at startup, so the sweep that needs these does not start"
        FAILURES=$((FAILURES + 1))
      else
        info "${SWEEPER_USER} holds all ${sweeper_held} declared table privileges"
      fi
    fi

    # Drift guard. The migration is the source of the surface above; if it names
    # a table this script does not, the check just ran over an incomplete set.
    # It skips rather than fails when the file cannot be read, so a host without
    # the source tree is not stopped by a check it cannot perform.
    sweeper_migration="$HERE/../../infrastructure/postgres/migrations/20261212000010_sweeper_table_grants.sql"
    if [ -f "$sweeper_migration" ]; then
      migration_tables="$(sed -n '/selects text\[\] := ARRAY\[/,/^  \];/p' "$sweeper_migration" | grep -oE "'[A-Za-z]+'" | tr -d "'" | sort -u)"
      verified_tables="$(printf '%s\n' BlueprintRecordState BlueprintTransition ApprovalRequest ApprovalStep CommOutbox SequenceEnrollment | sort -u)"
      if [ -z "$migration_tables" ]; then
        info "could not read the sweeper's SELECT surface out of the migration; the drift check was skipped"
      elif ! diff -q <(printf '%s\n' "$migration_tables") <(printf '%s\n' "$verified_tables") >/dev/null; then
        bad "the sweeper's SELECT surface in the migration and in this script disagree: $(printf '%s\n' "$migration_tables" | tr '\n' ' ')"
        bad "  add the new table to the declared list above so its grant is verified"
        FAILURES=$((FAILURES + 1))
      fi
    fi
  fi

  # The relay's identity. It is the only role allowed across tenants, so this is
  # the check that keeps it that way: NOBYPASSRLS, owns nothing, holds outbox
  # privileges and nothing else, and carries the one policy that lets it read
  # every tenant's outbox rows. Then the capability itself is proved by logging
  # in as the relay and counting the rows the owner counts, because a grant that
  # exists is not the same as a query that works.
  if [ "$POSTURE" != "off" ]; then
    relay_report="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -F'|' -c "
      WITH r AS (SELECT rolsuper, rolbypassrls, rolcanlogin, oid FROM pg_roles WHERE rolname = '${RELAY_USER}')
      SELECT coalesce((SELECT CASE WHEN rolsuper THEN 'superuser'
                                   WHEN NOT rolcanlogin THEN 'nologin'
                                   WHEN rolbypassrls THEN 'bypassrls'
                                   ELSE 'ok' END FROM r), 'missing'),
             (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relowner = (SELECT oid FROM r)),
             (SELECT count(*) FROM information_schema.role_table_grants g
               WHERE g.grantee = '${RELAY_USER}' AND g.table_schema = 'public'
                 AND g.table_name <> 'OutboxMessage'),
             (to_regclass('public.\"OutboxMessage\"') IS NOT NULL)::text,
             (SELECT count(*) FROM pg_policies
               WHERE schemaname = 'public' AND tablename = 'OutboxMessage'
                 AND policyname = 'nexus_relay_outbox' AND '${RELAY_USER}'::name = ANY(roles))::text
    ")" || { bad "could not read the relay role from the catalog"; FAILURES=$((FAILURES + 1)); }
    IFS='|' read -r relay_state relay_owns relay_stray has_outbox relay_policy <<<"$relay_report"

    case "$relay_state" in
      ok) info "role ${RELAY_USER}: exists, can log in, NOBYPASSRLS (cross-tenant access is a policy, not an attribute)" ;;
      missing)
        bad "role ${RELAY_USER} is missing: the relay has no identity of its own, and as nexus_app it reads zero outbox rows and delivers nothing, with no error"
        bad "  fix: run scripts/db/apply-rls.sh against this database (it creates both roles)"
        FAILURES=$((FAILURES + 1)) ;;
      *)
        bad "role ${RELAY_USER} is ${relay_state}; it must be a plain login role with no bypass"
        FAILURES=$((FAILURES + 1)) ;;
    esac
    if [ "${relay_owns:-0}" -ne 0 ]; then
      bad "${RELAY_USER} owns ${relay_owns} table(s); it must own nothing"
      FAILURES=$((FAILURES + 1))
    fi
    if [ "${relay_stray:-0}" -ne 0 ]; then
      bad "${RELAY_USER} holds privileges on ${relay_stray} table(s) that are not the outbox; the grant is SELECT and UPDATE on the outbox tables only"
      FAILURES=$((FAILURES + 1))
    fi
    if [ "$has_outbox" = "true" ]; then
      if [ "${relay_policy:-0}" -ne 1 ]; then
        bad "\"OutboxMessage\" carries no nexus_relay_outbox policy bound to ${RELAY_USER}, so the relay reads zero rows and delivers nothing, silently"
        bad "  fix: run scripts/db/apply-rls.sh against this database"
        FAILURES=$((FAILURES + 1))
      else
        info "relay policy on \"OutboxMessage\": present, bound to ${RELAY_USER} only"
      fi
      if [ -n "$RELAY_PASSWORD" ]; then
        url_no_pw_relay="$(printf '%s' "$url" | sed -E 's#^([a-z]+://)[^/@]*@#\1#')"
        owner_rows="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM "OutboxMessage"')" \
          || owner_rows="?"
        if relay_rows="$(PGPASSWORD="$RELAY_PASSWORD" psql "$url_no_pw_relay" -U "$RELAY_USER" -X -q -A -t -c 'SELECT count(*) FROM "OutboxMessage"' 2>/dev/null)"; then
          if [ "$relay_rows" = "$owner_rows" ]; then
            info "relay reads \"OutboxMessage\" as ${RELAY_USER}: ${relay_rows} row(s), the same count the owner sees"
          else
            bad "the relay reads ${relay_rows} outbox row(s) where the owner sees ${owner_rows}: it is bound by a policy it should not be"
            FAILURES=$((FAILURES + 1))
          fi
        else
          bad "cannot read \"OutboxMessage\" as ${RELAY_USER} with POSTGRES_RELAY_PASSWORD; the relay cannot either, and delivery stops"
          FAILURES=$((FAILURES + 1))
        fi
      else
        info "relay capability not proved: no relay password in the environment (the deploy always has one)"
      fi
      # Denial, not capability. The relay's narrowness is one GRANT line in
      # 20261210120300_relay_role.sql: SELECT and UPDATE on the outbox tables and
      # nothing else anywhere. A gate that only asks the relay to read what it may
      # read cannot notice that grant widening, and a widened relay is a second
      # cross-tenant identity nobody designed. So ask it, over a real connection,
      # for two things it must be refused, and fail when either one succeeds.
      if [ -n "$RELAY_PASSWORD" ]; then
        url_no_pw_relay="$(printf '%s' "$url" | sed -E 's#^([a-z]+://)[^/@]*@#\1#')"
        other_tables="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
          SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'OutboxMessage'")"
        # Ticket first when this database has one, because it is the table a
        # widened relay would reach first and the name the operator needs to
        # see. Otherwise the first table the relay holds no SELECT on.
        deny_table="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
          SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'OutboxMessage'
          ORDER BY (c.relname = 'Ticket') DESC,
                   (NOT has_table_privilege('${RELAY_USER}', c.oid, 'SELECT')) DESC,
                   c.relname
          LIMIT 1")"
        if [ -z "$deny_table" ]; then
          if [ "${other_tables:-0}" -eq 0 ]; then
            info "relay denial not proved here: this database has no table other than \"OutboxMessage\" to be refused on"
          else
            bad "${RELAY_USER} can SELECT every table in this database (${other_tables} besides the outbox); its grant is SELECT and UPDATE on the outbox tables only"
            bad "  fix: narrow the grant in 20261210120300_relay_role.sql, then re-run scripts/db/apply-rls.sh"
            FAILURES=$((FAILURES + 1))
          fi
        else
          if deny_err="$(PGPASSWORD="$RELAY_PASSWORD" psql "$url_no_pw_relay" -U "$RELAY_USER" -X -q -A -t -c "SELECT count(*) FROM \"${deny_table}\"" 2>&1)"; then
            bad "${RELAY_USER} read \"${deny_table}\", which it was never granted: the GRANT in 20261210120300_relay_role.sql has been widened"
            bad "  a role that reads more than the outbox is a cross-tenant boundary nobody designed; narrow the grant, then re-run apply-rls.sh"
            FAILURES=$((FAILURES + 1))
          elif grep -q 'permission denied' <<< "$deny_err"; then
            info "relay denial on \"${deny_table}\": SELECT refused with permission denied, as its grant requires"
          else
            bad "cannot prove ${RELAY_USER} is refused on \"${deny_table}\": the query failed for another reason: $(printf '%s' "$deny_err" | head -1)"
            bad "  a check that cannot see the refusal is not a pass; read the error above"
            FAILURES=$((FAILURES + 1))
          fi
        fi
        # The outbox grant is SELECT and UPDATE. DELETE is the verb an
        # over-broad grant would use to destroy another tenant's events, and
        # WHERE false keeps the probe harmless if it is ever permitted.
        if del_err="$(PGPASSWORD="$RELAY_PASSWORD" psql "$url_no_pw_relay" -U "$RELAY_USER" -X -q -A -t -c 'DELETE FROM "OutboxMessage" WHERE false' 2>&1)"; then
          bad "${RELAY_USER} was allowed to DELETE from \"OutboxMessage\"; its grant is SELECT and UPDATE only"
          bad "  fix: narrow the grant in 20261210120300_relay_role.sql, then re-run scripts/db/apply-rls.sh"
          FAILURES=$((FAILURES + 1))
        elif grep -q 'permission denied' <<< "$del_err"; then
          info "relay denial on \"OutboxMessage\": DELETE refused with permission denied, as its SELECT, UPDATE grant requires"
        else
          bad "cannot prove ${RELAY_USER} is refused DELETE on \"OutboxMessage\": the statement failed for another reason: $(printf '%s' "$del_err" | head -1)"
          FAILURES=$((FAILURES + 1))
        fi
      fi
    fi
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

  # The escape hatch is gone, and this is the only check that reads what a policy
  # SAYS. 20261210120000 creates the disjunct and 20261211180000 removes it in the
  # same apply-rls run, and ticket's own chain does the same for its four tables.
  # A body that still reads nexus_cross_tenant() therefore means this database was
  # left in the window between those two files: widened, and invisible to every
  # other check here, which asks which policies exist and not what they contain.
  if ! widened="$(psql "$url" -X -q -A -t -v ON_ERROR_STOP=1 -c "
    SELECT string_agg(tablename || ':' || policyname, ', ' ORDER BY tablename, policyname)
    FROM pg_policies
    WHERE schemaname = 'public'
      AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%nexus_cross_tenant%'")"; then
    bad "could not read pg_policies to check what the policy bodies say."
    bad "  a check that cannot see the catalog is not a pass; read the error above, then re-run"
    FAILURES=$((FAILURES + 1))
    continue
  fi
  if [ -n "$widened" ]; then
    bad "these policies still read nexus_cross_tenant(): ${widened}"
    bad "  the function is created by 20261210120000 and dropped by 20261211180000 in the same apply-rls run,"
    bad "  so a policy naming it means this database was left mid-run: widened, and one setting away from"
    bad "  reading every tenant's rows. Once the drop has run, evaluating that policy also fails outright."
    bad "  fix: re-run scripts/db/apply-rls.sh against this database at its declared posture"
    FAILURES=$((FAILURES + 1))
  else
    info "no policy reads nexus_cross_tenant(): the cross-tenant escape hatch is not installed here"
  fi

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
        bad "  fix: run scripts/db/apply-rls.sh against this database at posture ${POSTURE}, or change the declared posture"
        FAILURES=$((FAILURES + 1))
      fi
      if [ -n "$missing_rls" ]; then
        bad "these tables carry a tenant policy but RLS is not enabled on them, so the policy does nothing: ${missing_rls}"
        bad "  fix: the same apply-rls.sh run enables RLS on every tenantId table"
        FAILURES=$((FAILURES + 1))
      fi
      if [ "$POSTURE" = "enforced" ] && [ -n "$missing_force" ]; then
        bad "posture enforced says FORCE on every tenantId table. These are not forced, so their owner bypasses them: ${missing_force}"
        bad "  fix: re-run scripts/db/apply-rls.sh --posture enforced against this database"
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
  printf '\n%d check(s) failed: the installed state does not match the declared posture.\n' "$FAILURES" >&2
  exit 1
fi
printf '\ninstalled state matches the declared posture on %d database(s).\n' "${#DB_URLS[@]}"
