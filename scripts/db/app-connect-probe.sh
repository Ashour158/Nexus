#!/usr/bin/env bash
# Does the APPLICATION role reach the application's data in a restored copy?
#
# THE GAP THIS CLOSES
#   A restore drill that compares row counts does it as the cluster superuser.
#   That proves the bytes arrived. It does not prove the application can log in,
#   and it does not prove that when it logs in it sees the tenant's rows:
#     - a table with RLS enforced and no tenant bound returns zero rows and exits
#       clean, so a SELECT that only checks the exit code calls it healthy;
#     - a GRANT lost between the dump and globals.sql is invisible to an owner
#       count, because the owner reads the rows either way.
#
# THREE STATES, NOT TWO
#   ok            connected, authenticated, read the tenant's rows
#   read_nothing  connected and authenticated, the tenant has rows, the role saw 0
#   read_short    connected and authenticated, saw fewer rows than the owner does
#   not_permitted connected and authenticated, refused the read
#   not_connected did not get in (refused, bad password, no such role, no pg_hba)
#   not_probed    could not run the check (no tenant-scoped table, or the owner
#                 connection failed) - the caller must not read this as a pass
#
# Exit codes: 0 ok, 1 read nothing / fewer rows, 2 not permitted or the read
# failed, 3 did not connect, 4 could not probe.
#
# The password is read from the environment (NEXUS_PROBE_PASSWORD), never from
# argv, so it does not show up in ps.
#
#   NEXUS_PROBE_PASSWORD=... scripts/db/app-connect-probe.sh \
#     --host 127.0.0.1 --port 55499 --db nexus_drill_x --role nexus_app --owner nexus
#
# Prints one JSON object on stdout. Human lines go to stderr.
set -uo pipefail

HOST=127.0.0.1
PORT=5432
DB=""
ROLE=nexus_app
OWNER=nexus
TABLE_COLUMN=tenantId
SETTING=app.current_tenant_id

usage() { sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) HOST="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --db) DB="${2:?}"; shift 2 ;;
    --role) ROLE="${2:?}"; shift 2 ;;
    --owner) OWNER="${2:?}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown argument: %s (try --help)\n' "$1" >&2; exit 2 ;;
  esac
done
[ -n "$DB" ] || { printf 'error: --db is required\n' >&2; exit 2; }
command -v psql >/dev/null 2>&1 || { printf 'error: psql is required\n' >&2; exit 3; }

PASSWORD="${NEXUS_PROBE_PASSWORD:-}"

jesc() { printf '%s' "$1" | tr '\n\t' '  ' | sed 's/\\/\\\\/g; s/"/\\"/g'; }

emit() { # state detail [table] [tenant] [app_rows] [owner_rows]
  printf '{"state":"%s","database":"%s","role":"%s","table":"%s","tenant":"%s","app_rows":%s,"owner_rows":%s,"detail":"%s"}\n' \
    "$1" "$(jesc "$DB")" "$(jesc "$ROLE")" "$(jesc "${3:-}")" "$(jesc "${4:-}")" \
    "${5:-null}" "${6:-null}" "$(jesc "$2")"
}

say() { printf '%s\n' "$*" >&2; }

owner_psql() {
  PGPASSWORD="${NEXUS_PROBE_OWNER_PASSWORD:-}" \
    psql -X -q -A -t -v ON_ERROR_STOP=1 -h "$HOST" -p "$PORT" -U "$OWNER" -d "$DB" "$@"
}

app_psql() {
  PGPASSWORD="$PASSWORD" \
    psql -X -q -A -t -v ON_ERROR_STOP=1 -h "$HOST" -p "$PORT" -U "$ROLE" -d "$DB" "$@"
}

# ─── 1. which table to ask about ────────────────────────────────────────────
# Any table with RLS enforced and a tenant column. The one with the most rows
# wins, so the probe measures a table that can actually return something.
CANDIDATES="$(owner_psql -c "
  select c.relname
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind = 'r'
    and c.relrowsecurity
    and exists (select 1 from pg_attribute a
                where a.attrelid = c.oid and a.attname = '$TABLE_COLUMN'
                  and a.attnum > 0 and not a.attisdropped)
  order by c.relname
  limit 25" 2>/dev/null)" || CANDIDATES=""

if [ -z "$CANDIDATES" ]; then
  # Say which kind of nothing this is. "Tenant columns exist and none of them is
  # policied" is a finding about the database; "there is no tenant column" is a
  # fact about its shape. Reporting both as the same thing would hide the first.
  TENANT_TABLES="$(owner_psql -c "
    select count(*) from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and exists (select 1 from pg_attribute a
                  where a.attrelid = c.oid and a.attname = '$TABLE_COLUMN'
                    and a.attnum > 0 and not a.attisdropped)" 2>/dev/null)"
  case "$TENANT_TABLES" in ''|*[!0-9]*) TENANT_TABLES=0 ;; esac
  if [ "$TENANT_TABLES" -gt 0 ]; then
    detail="$TENANT_TABLES table(s) here have a $TABLE_COLUMN column and none of them has row-level security enabled, so there is no tenant to bind"
  else
    detail="no table in this database has a $TABLE_COLUMN column"
  fi
  say "not probed: $detail"
  emit not_probed "$detail"
  exit 4
fi

TABLE=""
OWNER_ROWS=0
while IFS= read -r cand; do
  [ -n "$cand" ] || continue
  n="$(owner_psql -c "select count(*) from public.\"$cand\"" 2>/dev/null)" || continue
  case "$n" in ''|*[!0-9]*) continue ;; esac
  if [ "$n" -gt "$OWNER_ROWS" ]; then OWNER_ROWS="$n"; TABLE="$cand"; fi
done <<EOF
$CANDIDATES
EOF

if [ -z "$TABLE" ] || [ "$OWNER_ROWS" -eq 0 ]; then
  say "not probed: the tenant-scoped tables in $DB are empty, so a read cannot distinguish a working policy from a broken one"
  emit not_probed "every table with RLS and a $TABLE_COLUMN column is empty"
  exit 4
fi

# The tenant with the most rows, so the expectation cannot be satisfied by an
# accidental single row.
TENANT="$(owner_psql -c "select \"$TABLE_COLUMN\" from public.\"$TABLE\" where \"$TABLE_COLUMN\" is not null group by 1 order by count(*) desc, 1 limit 1" 2>/dev/null)"
if [ -z "$TENANT" ]; then
  say "not probed: $TABLE has no non-null $TABLE_COLUMN"
  emit not_probed "$TABLE has no non-null $TABLE_COLUMN"
  exit 4
fi
# psql does not interpolate :'t' in a -c string, only on stdin, so the tenant
# goes in through -f - rather than being spliced into the SQL here.
OWNER_TENANT_ROWS="$(printf 'select count(*) from public."%s" where "%s" = :'"'"'t'"'"'\n' "$TABLE" "$TABLE_COLUMN" \
  | owner_psql -v t="$TENANT" -f - 2>/dev/null)"
case "$OWNER_TENANT_ROWS" in ''|*[!0-9]*) OWNER_TENANT_ROWS=0 ;; esac
if [ "$OWNER_TENANT_ROWS" -eq 0 ]; then
  say "not probed: could not count the owner's rows for tenant $TENANT in $TABLE"
  emit not_probed "the owner connection could not count rows for the chosen tenant"
  exit 4
fi
say "probing as $ROLE: $TABLE, tenant $TENANT, owner sees $OWNER_TENANT_ROWS row(s)"

# ─── 2. did it get in at all ────────────────────────────────────────────────
CONNECT_ERR="$(app_psql -c 'select 1' 2>&1 >/dev/null)"
if [ "$?" -ne 0 ]; then
  case "$CONNECT_ERR" in
    *"password authentication failed"*) detail="authentication failed: the role exists and the password was rejected" ;;
    *"does not exist"*)                 detail="the role or the database does not exist on the restored cluster" ;;
    *"no pg_hba.conf entry"*)           detail="no pg_hba.conf entry allows the role from this address" ;;
    *"is not permitted to log in"*)     detail="the role cannot log in" ;;
    *"Connection refused"*|*"could not connect"*|*"timeout"*) detail="could not reach the server" ;;
    *) detail="$(printf '%s' "$CONNECT_ERR" | head -n 1)" ;;
  esac
  say "did not connect as $ROLE: $detail"
  emit not_connected "$detail" "$TABLE" "$TENANT" null "$OWNER_TENANT_ROWS"
  exit 3
fi

# ─── 3. can it read the tenant's rows ───────────────────────────────────────
# The binding is transaction-local on purpose, exactly as the services set it:
# a session-level SET would leak into the next request on a pooled connection.
READ_OUT="$(app_psql -v t="$TENANT" -f - 2>"${TMPDIR:-/tmp}/app-probe.$$.err" <<SQL
begin;
select set_config('$SETTING', :'t', true);
select count(*) from public."$TABLE" where "$TABLE_COLUMN" = :'t';
commit;
SQL
)"
READ_RC=$?
READ_ERR="$(cat "${TMPDIR:-/tmp}/app-probe.$$.err" 2>/dev/null)"
rm -f "${TMPDIR:-/tmp}/app-probe.$$.err"

if [ "$READ_RC" -ne 0 ]; then
  case "$READ_ERR" in
    *"permission denied"*)
      say "connected as $ROLE but not permitted to read $TABLE"
      emit not_permitted "permission denied reading $TABLE" "$TABLE" "$TENANT" null "$OWNER_TENANT_ROWS"
      exit 2 ;;
    *)
      say "connected as $ROLE but the read failed: $(printf '%s' "$READ_ERR" | head -n 1)"
      emit query_failed "$(printf '%s' "$READ_ERR" | head -n 1)" "$TABLE" "$TENANT" null "$OWNER_TENANT_ROWS"
      exit 2 ;;
  esac
fi

APP_ROWS="$(printf '%s\n' "$READ_OUT" | sed '/^$/d' | tail -n 1)"
case "$APP_ROWS" in
  ''|*[!0-9]*)
    say "connected as $ROLE but the row count could not be read from the output"
    emit query_failed "the count query returned no usable number" "$TABLE" "$TENANT" null "$OWNER_TENANT_ROWS"
    exit 2 ;;
esac

# ─── 4. the verdict ─────────────────────────────────────────────────────────
if [ "$APP_ROWS" -eq 0 ]; then
  say "connected as $ROLE but read NOTHING from $TABLE for tenant $TENANT, where the owner reads $OWNER_TENANT_ROWS: the policy or the binding is wrong, not the restore"
  emit read_nothing "read 0 rows where the owner reads $OWNER_TENANT_ROWS: RLS is enforced but the tenant binding did not take effect, or the grant is missing" \
    "$TABLE" "$TENANT" 0 "$OWNER_TENANT_ROWS"
  exit 1
fi
if [ "$APP_ROWS" -lt "$OWNER_TENANT_ROWS" ]; then
  say "connected as $ROLE but read $APP_ROWS of the owner's $OWNER_TENANT_ROWS rows for tenant $TENANT"
  emit read_short "read $APP_ROWS of the owner's $OWNER_TENANT_ROWS rows: part of the tenant's data is unreachable through the application role" \
    "$TABLE" "$TENANT" "$APP_ROWS" "$OWNER_TENANT_ROWS"
  exit 1
fi
if [ "$APP_ROWS" -gt "$OWNER_TENANT_ROWS" ]; then
  say "connected as $ROLE and read $APP_ROWS rows for tenant $TENANT, MORE than the owner's $OWNER_TENANT_ROWS"
  emit read_more "read more rows than the owner for one tenant: the tenant isolation is not holding" \
    "$TABLE" "$TENANT" "$APP_ROWS" "$OWNER_TENANT_ROWS"
  exit 1
fi

say "ok: $ROLE connected, authenticated and read $APP_ROWS row(s) of $TABLE for tenant $TENANT"
emit ok "" "$TABLE" "$TENANT" "$APP_ROWS" "$OWNER_TENANT_ROWS"
exit 0
