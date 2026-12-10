#!/usr/bin/env bash
# UserRole had no RLS and no policy in any migration: the one auth table that was
# unprotected at every posture. This runs the migration chain from an empty
# database, in order, the way a deploy does - no helper is defined here, because a
# suite that defines nexus_current_tenant() itself cannot tell you whether the
# migration that needs it applies in its own chain. That is exactly how the first
# cut of this passed locally and failed with 42883 on a clean database.
#
#   red    the chain through 20261211170300: a tenant-bound request, and a
#          login-path request, each read every tenant's UserRole rows
#   green  20261211170400 applied on top: tenant-bound sees only its own; the
#          login path sees only the named person's; nothing bound sees nothing;
#          a write for another tenant's user is refused, one inside the tenant is
#          accepted, and the login path cannot write
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
MIG_DIR="$REPO/services/auth-service/prisma/migrations"
NEW="$MIG_DIR/20261211170400_auth_userrole_policies/migration.sql"
CHILD="$MIG_DIR/20261211170000_auth_child_table_policies/migration.sql"
[ -f "$NEW" ] || { echo "FAIL migration not found: $NEW" >&2; exit 1; }
export LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-/tmp/pgroot/usr/lib/x86_64-linux-gnu}
export PATH=${PG_BINDIR:-/tmp/pgroot/usr/lib/postgresql/14/bin}:$PATH
PORT=${PORT:-55684}
W=$(mktemp -d); UP=0
cleanup(){ [ "$UP" -eq 1 ] && pg_ctl -D "$W/d" -m immediate stop >/dev/null 2>&1; rm -rf "$W"; }
trap cleanup EXIT INT TERM
CHECKS=0; FAILS=0
check(){ CHECKS=$((CHECKS+1)); if [ "$2" = "$3" ]; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3" >&2; FAILS=$((FAILS+1)); fi; }

initdb -D "$W/d" -U nexus --auth=trust -E UTF8 >"$W/initdb.log" 2>&1 || { tail -3 "$W/initdb.log" >&2; echo "FAIL initdb"; exit 1; }
pg_ctl -D "$W/d" -o "-p $PORT -c listen_addresses=127.0.0.1 -k $W" -l "$W/log" start >/dev/null 2>&1 || { tail -3 "$W/log" >&2; echo "FAIL start"; exit 1; }
UP=1
OWNER(){ psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PORT" -U nexus -d auth "$@"; }
psql -X -q -h 127.0.0.1 -p "$PORT" -U nexus -d postgres -c "create database auth" >/dev/null
OWNER -c "CREATE ROLE nexus_app LOGIN NOSUPERUSER NOBYPASSRLS" >/dev/null

# ─── the chain, in order, from empty ───────────────────────────────────────
failed=""
for d in $(ls -d "$MIG_DIR"/*/ | sort); do
  f="${d}migration.sql"; [ -f "$f" ] || continue
  name="$(basename "$d")"
  [ "$name" = "20261211170400_auth_userrole_policies" ] && continue
  if ! OWNER -f "$f" >"$W/m.log" 2>&1; then failed="$failed $name"; fi
done
check "the chain through 20261211170300 applies from an empty database" "" "$failed"
check "20261211170000 carries no reference to nexus_current_tenant (the 42883 regression)" "0" \
  "$(grep -c 'nexus_current_tenant' "$CHILD")"
check "the new migration calls no function the chain does not create" "0" \
  "$(grep -v '^[[:space:]]*--' "$NEW" | grep -c 'nexus_current_tenant')"

OWNER -f - >/dev/null <<'SQL'
INSERT INTO "Tenant"(id,slug,name,"updatedAt") VALUES ('t-alpha','alpha','Alpha',now()),('t-beta','beta','Beta',now());
INSERT INTO "User"(id,"tenantId",email,"keycloakId","firstName","lastName","updatedAt") VALUES
 ('u-a','t-alpha','ada@a.test','kc-a','Ada','A',now()),('u-b','t-beta','bob@b.test','kc-b','Bob','B',now());
INSERT INTO "Role"(id,"tenantId",name,"updatedAt") VALUES ('r-a','t-alpha','ADMIN',now()),('r-b','t-beta','ADMIN',now());
INSERT INTO "UserRole"(id,"userId","roleId") VALUES ('ur-a','u-a','r-a'),('ur-b','u-b','r-b');
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nexus_app;
SQL

APP(){ PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<SQL 2>&1
$1
SQL
}
read_roles(){ local sets=""; for kv in "$@"; do sets="${sets}select set_config('${kv%%=*}', '${kv#*=}', true);"$'\n'; done
  printf 'begin;\n%sselect coalesce(string_agg(id, %s order by id), %s) from "UserRole";\ncommit;\n' "$sets" "'|'" "'none'" | APP "$(cat)"; }
lastline(){ printf '%s\n' "$1" | sed '/^$/d' | tail -n 1; }
try_write(){ local sets=""; for kv in "$@"; do sets="${sets}select set_config('${kv%%=*}', '${kv#*=}', true);"$'\n'; done
  printf 'begin;\n%s%s\nrollback;\n' "$sets" "$TRY_SQL" | APP "$(cat)" >"$W/w.out" 2>&1
  if grep -qi 'row-level security' "$W/w.out"; then printf 'refused'; else printf 'accepted'; fi; }

check "red: a tenant-bound request reads every tenant's assignments" "ur-a|ur-b" \
  "$(lastline "$(read_roles app.current_tenant_id=t-alpha)")"
check "red: the login path reads every tenant's assignments" "ur-a|ur-b" \
  "$(lastline "$(read_roles app.auth_user_id=u-b)")"

OWNER -f "$NEW" >"$W/new.log" 2>&1 || { tail -5 "$W/new.log" >&2; echo "FAIL the new migration did not apply"; exit 1; }

check "green: a tenant-bound read sees only its own tenant's assignments" "ur-a" \
  "$(lastline "$(read_roles app.current_tenant_id=t-alpha)")"
check "green: a tenant bound with another tenant's person reads only the tenant" "ur-a" \
  "$(lastline "$(read_roles app.current_tenant_id=t-alpha app.auth_user_id=u-b)")"
check "green: the login path sees only the named person's assignments" "ur-b" \
  "$(lastline "$(read_roles app.auth_user_id=u-b)")"
check "green: with nothing bound the table reads nothing" "none" "$(lastline "$(read_roles)")"

TRY_SQL='insert into "UserRole" values ('"'"'ur-x'"'"','"'"'u-b'"'"','"'"'r-b'"'"');'
check "green: a write for another tenant's user is refused" "refused" "$(try_write app.current_tenant_id=t-alpha)"
TRY_SQL='insert into "UserRole" values ('"'"'ur-y'"'"','"'"'u-a'"'"','"'"'r-a'"'"');'
check "green: a write inside the bound tenant is accepted" "accepted" "$(try_write app.current_tenant_id=t-alpha)"
check "green: the login path cannot write a role assignment" "refused" "$(try_write app.auth_user_id=u-b)"

check "UserRole has RLS on and exactly two policies" "t|2" \
  "$(OWNER -tA -F'|' -c "select relrowsecurity, (select count(*) from pg_policies where tablename='UserRole') from pg_class where relname='UserRole'")"
check "no policy reads the cross-tenant hatch apply-rls.sh fails on" "0" \
  "$(OWNER -tA -c "select count(*) from pg_policies where coalesce(qual,'')||coalesce(with_check,'') like '%nexus_cross_tenant%'")"
OWNER -f "$NEW" >"$W/new2.log" 2>&1 && rc=0 || rc=1
check "a second run succeeds (the file says it is idempotent)" "0" "$rc"

printf '\n%d checks, %d failed\n' "$CHECKS" "$FAILS"
[ "$FAILS" -eq 0 ]
