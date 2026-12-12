#!/usr/bin/env bash
# =============================================================================
# Prove a database's tenant-isolation posture, from the catalog.
#
#   scripts/prove-tenant-policies.sh --database nexus_crm --socket /tmp/pgsock
#   scripts/prove-tenant-policies.sh --database nexus_crm --admin-url "$PG_ADMIN_URL"
#   scripts/prove-tenant-policies.sh --database nexus_crm --socket /tmp/pgsock --negative-control
#
# WHY THIS EXISTS
# A migration that runs and does nothing is indistinguishable from one that
# worked, if the only thing you read is its exit code. That happened here: the
# posture applied to a database whose schema had not been created yet printed
# "tenant isolation: 0 tables have a policy" and exited zero. So this script
# asserts the OUTCOME from pg_catalog - every table that carries a tenantId
# column has a tenant_isolation policy - and names the tables that do not.
#
# WHAT IT PROVES, AND WHAT IT DOES NOT
# It proves coverage: the policies exist, they are on the right tables, and the
# application role is one the policies actually bind. It does NOT prove that a
# policy refuses another tenant's row; that needs rows and a bound session, and
# it is what tests/tenant-isolation/ is for. Coverage without behaviour is the
# shape this week exists to remove, so the two are reported separately rather
# than one standing in for the other.
#
# --negative-control drops one policy, re-runs the coverage check, requires it to
# FAIL, and restores. An assertion nobody has seen bite is a claim, not a check.
#
# Exit codes: 0 proved; 1 a gap was found (or the control did not bite); 2 the
# script could not run (no psql, no connection, no such database), which is not a
# verdict about the database and says so.
# =============================================================================
set -uo pipefail

DATABASE=""
SOCKET=""
ADMIN_URL=""
NEGATIVE_CONTROL=0

usage() { sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --database) DATABASE="${2:-}"; shift 2 ;;
    --socket) SOCKET="${2:-}"; shift 2 ;;
    --admin-url) ADMIN_URL="${2:-}"; shift 2 ;;
    --negative-control) NEGATIVE_CONTROL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown argument: %s (try --help)\n' "$1" >&2; exit 2 ;;
  esac
done

if [ -z "$DATABASE" ]; then
  printf 'ERROR: --database is required; this script answers for one database, never for the fleet.\n' >&2
  exit 2
fi
if ! command -v psql >/dev/null 2>&1; then
  printf 'ERROR: psql is not installed, so nothing was checked.\n' >&2
  exit 2
fi

PSQL=(psql -X -v ON_ERROR_STOP=1 -tA)
if [ -n "$ADMIN_URL" ]; then
  PSQL+=("$ADMIN_URL")
elif [ -n "$SOCKET" ]; then
  PSQL+=(-h "$SOCKET" -U "${PGUSER:-postgres}" -d "$DATABASE")
else
  printf 'ERROR: give --admin-url or --socket. There is no default connection, because a default is how a script checks the wrong database.\n' >&2
  exit 2
fi

if [ -n "$ADMIN_URL" ]; then
  # The database is named by --database, not by the URL, and the two must agree.
  url_db="${ADMIN_URL%%\?*}"; url_db="${url_db##*/}"
  if [ "$url_db" != "$DATABASE" ]; then
    printf 'ERROR: --database %s does not match the database in --admin-url (%s). Refusing to check one database and report on another.\n' "$DATABASE" "$url_db" >&2
    exit 2
  fi
fi

q() { "${PSQL[@]}" -c "$1" 2>&1; }

if ! q 'select 1' >/dev/null; then
  printf 'ERROR: cannot connect to %s; nothing was checked.\n' "$DATABASE" >&2
  exit 2
fi

printf 'tenant posture: %s\n' "$DATABASE"

# ── 1. the schema is actually there ─────────────────────────────────────────
# Without this, an empty database passes every check below trivially: zero
# tenantId columns equals zero policies.
BASE_TABLES="$(q "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
                  where c.relkind='r' and n.nspname='public' and c.relname <> '_prisma_migrations'")"
if [ "${BASE_TABLES:-0}" -eq 0 ]; then
  printf '  FAIL schema public has no tables. The migrations have not run, so nothing about this database is proved.\n'
  exit 1
fi
printf '  tables: %s\n' "$BASE_TABLES"

# ── 2. every table carrying a tenantId column has a policy ──────────────────
TENANT_TABLES="$(q "select count(*) from information_schema.columns
                    where table_schema='public' and column_name='tenantId'")"
COVERED="$(q "select count(*) from pg_policies where schemaname='public' and policyname='tenant_isolation'")"
MISSING="$(q "select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
              where n.nspname='public' and c.relkind='r'
                and exists (select 1 from information_schema.columns col
                            where col.table_schema='public' and col.table_name=c.relname and col.column_name='tenantId')
                and not exists (select 1 from pg_policies p
                                where p.schemaname='public' and p.tablename=c.relname and p.policyname='tenant_isolation')
              order by 1")"
printf '  tables with a tenantId column: %s   tenant_isolation policies: %s\n' "$TENANT_TABLES" "$COVERED"

STATUS=0
if [ -n "$MISSING" ]; then
  printf '  FAIL tables with a tenantId column and no tenant_isolation policy:\n'
  printf '%s\n' "$MISSING" | sed 's/^/    /'
  STATUS=1
else
  printf '  ok   every table with a tenantId column has a tenant_isolation policy\n'
fi

# ── 3. RLS enabled with no policy at all is a table that reads as empty ─────
# A child table inherits its tenant through its parent, so a policy on it has a
# different name; what matters is that it has SOME policy. A table with RLS on
# and nothing else returns zero rows to the application role and looks like an
# empty list rather than a mistake.
NAKED="$(q "select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
            where n.nspname='public' and c.relkind='r' and c.relrowsecurity
              and not exists (select 1 from pg_policies p where p.schemaname='public' and p.tablename=c.relname)
            order by 1")"
if [ -n "$NAKED" ]; then
  printf '  FAIL row level security is on with no policy at all (the application role reads these as empty):\n'
  printf '%s\n' "$NAKED" | sed 's/^/    /'
  STATUS=1
else
  printf '  ok   no table has row level security with no policy\n'
fi

# ── 4. the role the application connects as is one the policies bind ────────
ROLE_STATE="$(q "select coalesce((select case when rolsuper then 'SUPERUSER'
                        when rolbypassrls then 'BYPASSRLS' else 'bound' end
                   from pg_roles where rolname='nexus_app'), 'missing')")"
case "$ROLE_STATE" in
  bound) printf '  ok   nexus_app exists and is NOSUPERUSER NOBYPASSRLS\n' ;;
  missing) printf '  FAIL nexus_app does not exist; the services connect as it and nothing binds them without it\n'; STATUS=1 ;;
  *) printf '  FAIL nexus_app is %s, so no policy applies to it\n' "$ROLE_STATE"; STATUS=1 ;;
esac

# ── 5. the control: drop one policy and require the check to bite ───────────
if [ "$NEGATIVE_CONTROL" -eq 1 ]; then
  VICTIM="$(q "select tablename from pg_policies where schemaname='public' and policyname='tenant_isolation' order by tablename limit 1")"
  if [ -z "$VICTIM" ]; then
    printf '  FAIL negative control: there is no tenant_isolation policy to drop, so the control cannot run\n'
    exit 1
  fi
  printf '  control: dropping tenant_isolation on "%s" and re-running the coverage check\n' "$VICTIM"
  q "drop policy tenant_isolation on \"$VICTIM\"" >/dev/null
  CONTROL_MISSING="$(q "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r'
        and exists (select 1 from information_schema.columns col
                    where col.table_schema='public' and col.table_name=c.relname and col.column_name='tenantId')
        and not exists (select 1 from pg_policies p
                        where p.schemaname='public' and p.tablename=c.relname and p.policyname='tenant_isolation')")"
  # Restore before judging, so a failure to bite cannot leave the database worse.
  RESTORE_SQL="ALTER TABLE \"$VICTIM\" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON \"$VICTIM\";
    CREATE POLICY tenant_isolation ON \"$VICTIM\"
      USING (nexus_cross_tenant() OR \"tenantId\" = nexus_current_tenant())
      WITH CHECK (nexus_cross_tenant() OR \"tenantId\" = nexus_current_tenant());"
  q "$RESTORE_SQL" >/dev/null
  if [ "${CONTROL_MISSING:-0}" -eq 0 ]; then
    printf '  FAIL the control did not bite: the coverage check passed with a policy dropped, so it proves nothing\n'
    STATUS=1
  else
    printf '  ok   the control bit: %s table(s) uncovered with one policy removed, and the policy was restored\n' "$CONTROL_MISSING"
  fi
fi

if [ "$STATUS" -ne 0 ]; then
  printf 'tenant posture: %s NOT proved\n' "$DATABASE"
  exit 1
fi
printf 'tenant posture: %s proved (coverage only; behaviour is tests/tenant-isolation/)\n' "$DATABASE"
