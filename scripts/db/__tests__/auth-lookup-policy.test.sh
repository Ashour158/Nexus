#!/usr/bin/env bash
# The three auth lookup policies are permissive, and permissive policies on one
# table are ORed. So a transaction that binds a tenant AND sets app.auth_email
# could read another tenant's User row. This test builds that transaction on
# purpose, because no call site does it today and a test of the real call sites
# would prove nothing about the hole.
#
#   case 1  the helper returns NULL, not an error, with no tenant bound
#   case 2  unpatched: tenant A bound + app.auth_email of a user in tenant B
#           reads tenant B's row                          <- the hole, shown red
#   case 3  patched: the same transaction reads nothing   <- the fix
#   case 4  login still works: no tenant bound, app.auth_email set, one row
#   case 5  a tenant-scoped read still sees its own tenant's rows
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
MIGRATION="$REPO/services/auth-service/prisma/migrations/20261211190000_auth_lookup_policies_require_no_tenant/migration.sql"
[ -f "$MIGRATION" ] || { echo "FAIL migration not found: $MIGRATION" >&2; exit 1; }
export LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-/tmp/pgroot/usr/lib/x86_64-linux-gnu}
export PATH=${PG_BINDIR:-/tmp/pgroot/usr/lib/postgresql/14/bin}:$PATH
PORT=${PORT:-55680}
W=$(mktemp -d); UP=0
cleanup(){ [ "$UP" -eq 1 ] && pg_ctl -D "$W/d" -m immediate stop >/dev/null 2>&1; rm -rf "$W"; }
trap cleanup EXIT INT TERM

CHECKS=0; FAILS=0
check(){ CHECKS=$((CHECKS+1)); if [ "$2" = "$3" ]; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3" >&2; FAILS=$((FAILS+1)); fi; }

initdb -D "$W/d" -U nexus --auth=trust -E UTF8 >"$W/initdb.log" 2>&1 || { tail -3 "$W/initdb.log" >&2; echo "FAIL initdb"; exit 1; }
pg_ctl -D "$W/d" -o "-p $PORT -c listen_addresses=127.0.0.1 -k $W" -l "$W/log" start >/dev/null 2>&1 || { tail -3 "$W/log" >&2; echo "FAIL start"; exit 1; }
UP=1
S(){ psql -X -q -A -t -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PORT" -U nexus -d auth "$@"; }
psql -X -q -h 127.0.0.1 -p "$PORT" -U nexus -d postgres -c "create database auth" >/dev/null

# the real helper, from 20261210120000_tenant_isolation_rls.sql
S -f - <<'SQL' >/dev/null
CREATE OR REPLACE FUNCTION nexus_current_tenant() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')
$$;
CREATE TABLE "User"(id text primary key, email text not null, "tenantId" text not null);
INSERT INTO "User" VALUES ('u-a','alice@a.test','tenant-a'),('u-b','bob@b.test','tenant-b');
CREATE ROLE nexus_app LOGIN NOSUPERUSER NOBYPASSRLS;
GRANT SELECT ON "User" TO nexus_app;
ALTER TABLE "User" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "User" USING ("tenantId" = nexus_current_tenant());
-- the policy as it ships today
CREATE POLICY auth_email_lookup_select ON "User" FOR SELECT
  USING (email = NULLIF(current_setting('app.auth_email', true), ''));
CREATE POLICY auth_user_id_lookup_select ON "User" FOR SELECT
  USING (id = NULLIF(current_setting('app.auth_user_id', true), ''));
CREATE TABLE "Invitation"("id" text primary key, "tokenHash" text not null, "tenantId" text not null);
INSERT INTO "Invitation" VALUES ('i-a','hash-a','tenant-a'),('i-b','hash-b','tenant-b');
GRANT SELECT, UPDATE ON "Invitation" TO nexus_app;
ALTER TABLE "Invitation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Invitation" USING ("tenantId" = nexus_current_tenant());
CREATE POLICY invite_token_lookup_select ON "Invitation" FOR SELECT
  USING ("tokenHash" = NULLIF(current_setting('app.invite_token', true), ''));
CREATE POLICY invite_token_lookup_update ON "Invitation" FOR UPDATE
  USING ("tokenHash" = NULLIF(current_setting('app.invite_token', true), ''));
SQL

# ─── case 1: the helper with nothing bound ─────────────────────────────────
check "helper returns NULL with no tenant bound" "" "$(S -c 'select nexus_current_tenant()')"
check "helper returns NULL rather than raising when the setting was never set" "0" "$(S -c "select count(*) from pg_settings where name='app.current_tenant_id'")"

# The dangerous transaction, run as the application role.
dangerous(){ # dangerous <label> ; prints the id it could read
  PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<'SQL'
begin;
select set_config('app.current_tenant_id', 'tenant-a', true);
select set_config('app.auth_email', 'bob@b.test', true);
select coalesce(string_agg(id, ',' order by id), 'none') from "User";
commit;
SQL
}
# psql prints the set_config results too; the last line is the read.
lastline(){ printf '%s\n' "$1" | sed '/^$/d' | tail -n 1; }

# ─── case 2: unpatched, the hole is real ───────────────────────────────────
OUT="$(dangerous)"; GOT="$(lastline "$OUT")"
check "unpatched: tenant A + bob@b.test reads tenant B's row too" "u-a,u-b" "$GOT"

# ─── case 2b: the same hole on the write side ─────────────────────────────
# Tenant A bound, and the token of tenant B's invitation. Permissive policies
# are ORed, so the token policy admitted the other tenant's row to UPDATE.
crossupdate(){
  PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<'SQL'
begin;
select set_config('app.current_tenant_id', 'tenant-a', true);
select set_config('app.invite_token', 'hash-b', true);
update "Invitation" set "tokenHash" = "tokenHash" where "tokenHash" = 'hash-b';
select coalesce(string_agg(id, ',' order by id), 'none') from "Invitation";
commit;
SQL
}
OUT="$(crossupdate)"; GOT="$(lastline "$OUT")"
check "unpatched: tenant A updates tenant B's invitation by token" "i-a,i-b" "$GOT"

# ─── case 3: the shipped migration, applied to the same schema ────────────
S -f "$MIGRATION" >/dev/null || { echo "FAIL the migration did not apply" >&2; exit 1; }
check "the migration leaves four lookup policies in place" "4" \
  "$(S -c "select count(*) from pg_policies where policyname like '%lookup%'")"
check "every lookup policy now carries the guard" "4" \
  "$(S -c "select count(*) from pg_policies where policyname like '%lookup%' and coalesce(qual,'') like '%IS NULL%' and coalesce(qual,'') like '%current_tenant_id%'")"
OUT="$(dangerous)"; GOT="$(lastline "$OUT")"
check "patched: the same transaction reads only its own tenant" "u-a" "$GOT"
case "$GOT" in *u-b*) check "patched: the other tenant's row is gone" "gone" "STILL VISIBLE" ;; *) check "patched: the other tenant's row is gone" "gone" "gone" ;; esac

OUT="$(crossupdate)"; GOT="$(lastline "$OUT")"
check "patched: the cross-tenant update no longer reaches tenant B's row" "i-a" "$GOT"

# and the accept path with no tenant bound still works
ACCEPT=$(PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<'SQL'
begin;
select set_config('app.invite_token', 'hash-b', true);
update "Invitation" set "tokenHash" = "tokenHash" where "tokenHash" = 'hash-b';
select coalesce(string_agg(id, ',' order by id), 'none') from "Invitation";
commit;
SQL
)
check "patched: accepting by token with no tenant bound still works" "i-b" "$(lastline "$ACCEPT")"

# ─── case 4: login still works, no tenant bound ────────────────────────────
LOGIN=$(PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<'SQL'
begin;
select set_config('app.auth_email', 'bob@b.test', true);
select coalesce(string_agg(id, ',' order by id), 'none') from "User";
commit;
SQL
)
check "patched: login by email still reads its one row" "u-b" "$(lastline "$LOGIN")"

# ─── case 5: a tenant-scoped read still works ──────────────────────────────
TENANTED=$(PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<'SQL'
begin;
select set_config('app.current_tenant_id', 'tenant-a', true);
select coalesce(string_agg(id, ',' order by id), 'none') from "User";
commit;
SQL
)
check "patched: a tenant-bound read still sees its own tenant" "u-a" "$(lastline "$TENANTED")"

# ─── case 6: no setting at all reads nothing ───────────────────────────────
BARE=$(PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<'SQL'
select coalesce(string_agg(id, ',' order by id), 'none') from "User";
SQL
)
check "patched: with nothing bound the table reads nothing" "none" "$BARE"

printf '\n%d checks, %d failed\n' "$CHECKS" "$FAILS"
[ "$FAILS" -eq 0 ] || exit 1
