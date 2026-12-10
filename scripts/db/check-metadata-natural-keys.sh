#!/usr/bin/env bash
# Preflight for the environments-and-promotion migration.
#
# The migration adds a unique natural key to ValidationRule, PageLayout and
# LayoutRule:
#
#   ValidationRule  (tenantId, objectType, name)
#   PageLayout      (tenantId, module, name)
#   LayoutRule      (tenantId, layoutId, name)
#
# On a database that already holds duplicate rows for any of those keys, the
# CREATE UNIQUE INDEX fails and the migration stops half-applied. This script
# answers that question BEFORE the migration runs, per database, per tenant, and
# exits non-zero naming the tenants that would block it.
#
# It reads only. It never writes, never locks for long (a plain GROUP BY over
# three small tables), and it is safe to run on production.
#
#   ./check-metadata-natural-keys.sh --database "postgresql://nexus_app:***@127.0.0.1:5432/nexus_metadata"
#   ./check-metadata-natural-keys.sh --database "$METADATA_DATABASE_URL"
#   ./check-metadata-natural-keys.sh --database ... --quiet     # failures only
#
# Exit codes: 0 = every database is ready, 1 = duplicates found (migration would
# fail), 2 = the check itself could not run (missing psql, unreachable database,
# table absent), 3 = usage error.
#
# Scope note: this checks the three objects the promotion path addresses by
# natural key. It does not check other tables.
set -euo pipefail

DATABASES=()
QUIET=0
MAX_SHOWN="${MAX_SHOWN:-20}"

die() { printf '\nerror: %s\n' "$*" >&2; exit 2; }
usage() { printf 'usage: %s --database <url> [--database <url> ...] [--quiet]\n' "$0" >&2; exit 3; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --database|-d) [ "$#" -ge 2 ] || usage; DATABASES+=("$2"); shift 2 ;;
    --quiet|-q) QUIET=1; shift ;;
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) usage ;;
  esac
done

[ "${#DATABASES[@]}" -gt 0 ] || usage
command -v psql >/dev/null 2>&1 || die "psql is required (install the postgresql client on this host)"

# Table name, natural key columns, human label. Keep in step with
# services/metadata-service/src/services/metadata-object-registry.ts.
CHECKS=(
  'ValidationRule|tenantId,objectType,name|custom validation rules'
  'PageLayout|tenantId,module,name|page layouts'
  'LayoutRule|tenantId,layoutId,name|layout rules'
)

FAILED=0
CHECKED=0

for db in "${DATABASES[@]}"; do
  [ -n "$db" ] || continue
  # Never print the URL: it carries the password.
  label="$(printf '%s' "$db" | sed -E 's#^[a-zA-Z0-9+]+://##; s#^[^@/]*@##; s#\?.*$##')"
  [ -n "$label" ] || label="(database)"
  # A Prisma-style `?schema=public` is not a libpq parameter; drop it so the
  # connection string works with psql. Everything else (sslmode and friends) is
  # passed through untouched.
  db_url="$(printf '%s' "$db" | sed -E 's/([?&])schema=[^&]*&?/\1/g; s/[?&]+$//')"

  psql "$db_url" -X -q -A -t -c 'SELECT 1' >/dev/null 2>&1 || {
    printf 'database %s: UNREACHABLE\n' "$label" >&2
    FAILED=1
    continue
  }

  printf 'database %s\n' "$label"
  for spec in "${CHECKS[@]}"; do
    table="${spec%%|*}"
    rest="${spec#*|}"
    cols="${rest%%|*}"
    what="${rest#*|}"

    exists="$(psql "$db_url" -X -q -A -t -c "SELECT to_regclass('public.\"$table\"') IS NOT NULL" 2>/dev/null || echo f)"
    if [ "$exists" != "t" ]; then
      printf '  %-16s SKIPPED (table does not exist yet)\n' "$table"
      continue
    fi
    CHECKED=$((CHECKED + 1))

    # Duplicates that would break the unique index.
    # Identifiers are quoted: Prisma's column names are camelCase and Postgres
    # folds unquoted names to lower case.
    quoted_cols="$(printf '%s' "$cols" | sed 's/[^,]*/"&"/g')"
    null_test="$(printf '%s' "$quoted_cols" | sed 's/,/ IS NULL OR /g; s/$/ IS NULL/')"

    dups="$(psql "$db_url" -X -q -A -F'|' -t -c "
      SELECT \"tenantId\", count(*) AS rows
      FROM \"$table\"
      GROUP BY $quoted_cols
      HAVING count(*) > 1
      ORDER BY rows DESC, \"tenantId\"
      LIMIT $MAX_SHOWN" 2>&1)" || {
        printf '  %-16s ERROR: %s\n' "$table" "$(printf '%s' "$dups" | head -1)"
        FAILED=1
        continue
      }

    # Rows the promotion path cannot address at all (empty key component).
    unaddressable="$(psql "$db_url" -X -q -A -F'|' -t -c "
      SELECT \"tenantId\", count(*)
      FROM \"$table\"
      WHERE $null_test
      GROUP BY \"tenantId\"
      ORDER BY 2 DESC
      LIMIT $MAX_SHOWN" 2>/dev/null || true)"

    if [ -n "$dups" ]; then
      printf '  %-16s BLOCKED: duplicate natural keys (%s)\n' "$table" "$what"
      printf '%s\n' "$dups" | while IFS='|' read -r tenant rows; do
        printf '      tenant %s: %s rows share one key\n' "$tenant" "$rows"
      done
      FAILED=1
    else
      printf '  %-16s ok (no duplicate natural keys)\n' "$table"
    fi

    if [ -n "$unaddressable" ]; then
      printf '  %-16s WARNING: rows with an empty key field (a promotion cannot address them):\n' "$table"
      printf '%s\n' "$unaddressable" | while IFS='|' read -r tenant rows; do
        printf '      tenant %s: %s rows\n' "$tenant" "$rows"
      done
    fi
  done
  [ "$QUIET" -eq 1 ] || printf '\n'
done

if [ "$CHECKED" -eq 0 ]; then
  die "no metadata tables were found in any database given; nothing was checked"
fi

if [ "$FAILED" -ne 0 ]; then
  printf '\nRESULT: the promotion migration would fail on at least one database above.\n' >&2
  printf 'Resolve the duplicates first: merge or rename the rows per tenant, then re-run this check.\n' >&2
  exit 1
fi

printf 'RESULT: clear. Every database given can take the unique natural keys.\n'
