#!/usr/bin/env bash
# 20261211170000_auth_child_table_policies has never run on a host, and it is
# the only migration that gives five auth tables a policy at all. This test runs
# the real file against a real Postgres and measures what it does, including the
# table it used to leave out.
#
#   red    before the migration: a tenant-bound request, and a login-path
#          request, each read every tenant's UserRole rows - the state the host
#          is in today, because UserRole has no RLS and no policy anywhere
#   green  after: tenant-bound reads see only their tenant's assignments; the
#          login arm sees only the named person's; nothing bound sees nothing;
#          a write for another tenant's user is refused; every write path that
#          exists (default role on login, invitation acceptance, assignRoles)
#          runs with a tenant bound and still works
#   shape  fifteen policies across the five tables, none reading the
#          cross-tenant hatch apply-rls.sh now fails on, and a second run
#          succeeds
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
MIGRATION="$REPO/services/auth-service/prisma/migrations/20261211170000_auth_child_table_policies/migration.sql"
[ -f "$MIGRATION" ] || { echo "FAIL migration not found: $MIGRATION" >&2; exit 1; }
export LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-/tmp/pgroot/usr/lib/x86_64-linux-gnu}
export PATH=${PG_BINDIR:-/tmp/pgroot/usr/lib/postgresql/14/bin}:$PATH
PORT=${PORT:-55681}
W=$(mktemp -d); UP=0
cleanup(){ [ "$UP" -eq 1 ] && pg_ctl -D "$W/d" -m immediate stop >/dev/null 2>&1; rm -rf "$W"; }
trap cleanup EXIT INT TERM

CHECKS=0; FAILS=0
check(){ CHECKS=$((CHECKS+1)); if [ "$2" = "$3" ]; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3" >&2; FAILS=$((FAILS+1)); fi; }
note(){ printf '     %s\n' "$1"; }

initdb -D "$W/d" -U nexus --auth=trust -E UTF8 >"$W/initdb.log" 2>&1 || { tail -3 "$W/initdb.log" >&2; echo "FAIL initdb"; exit 1; }
pg_ctl -D "$W/d" -o "-p $PORT -c listen_addresses=127.0.0.1 -k $W" -l "$W/log" start >/dev/null 2>&1 || { tail -3 "$W/log" >&2; echo "FAIL start"; exit 1; }
UP=1
OWNER(){ psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PORT" -U nexus -d auth "$@"; }
psql -X -q -h 127.0.0.1 -p "$PORT" -U nexus -d postgres -c "create database auth" >/dev/null

# The columns the five tables' policies reference, and nothing else.
OWNER -f - >/dev/null <<'SQL'
CREATE OR REPLACE FUNCTION nexus_current_tenant() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.current_tenant_id', true), '') $$;
CREATE TABLE "Tenant"(id text primary key, slug text not null, settings jsonb);
CREATE TABLE "User"(id text primary key, "tenantId" text not null, email text not null, "passwordHash" text);
CREATE TABLE "Session"(id text primary key, "userId" text not null, "refreshToken" text, "familyId" text, "expiresAt" timestamptz);
CREATE TABLE "PasswordReset"(id text primary key, "userId" text not null, token text not null);
CREATE TABLE "MfaConfiguration"(id text primary key, "userId" text not null, "enabledAt" timestamptz);
CREATE TABLE "UserRole"(id text primary key, "userId" text not null, "roleId" text not null);
CREATE TABLE "Role"(id text primary key, "tenantId" text not null, name text not null);
INSERT INTO "Tenant" VALUES ('tenant-a','a',null),('tenant-b','b',null);
INSERT INTO "User" VALUES ('u-a','tenant-a','alice@a.test','h'),('u-b','tenant-b','bob@b.test','h');
INSERT INTO "Role" VALUES ('r-a','tenant-a','ADMIN'),('r-b','tenant-b','ADMIN');
INSERT INTO "UserRole" VALUES ('ur-a','u-a','r-a'),('ur-b','u-b','r-b');
INSERT INTO "Session" VALUES ('s-a','u-a','tok-a','fam-a',now()),('s-b','u-b','tok-b','fam-b',now());
INSERT INTO "PasswordReset" VALUES ('pr-a','u-a','reset-a'),('pr-b','u-b','reset-b');
INSERT INTO "MfaConfiguration" VALUES ('m-a','u-a',now()),('m-b','u-b',now());
CREATE ROLE nexus_app LOGIN NOSUPERUSER NOBYPASSRLS;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nexus_app;
SQL

# Every measurement runs as the application role, in one transaction, so the
# settings are transaction-local exactly as they are in the service.
APP(){ # APP <sql>
  PGPASSWORD= psql -X -q -A -t -h 127.0.0.1 -p "$PORT" -U nexus_app -d auth -v ON_ERROR_STOP=1 -f - <<SQL 2>&1
$1
SQL
}
read_roles(){ # read_roles <settings...> ; prints the visible UserRole ids
  local sets=""
  for kv in "$@"; do sets="${sets}select set_config('${kv%%=*}', '${kv#*=}', true);"$'\n'; done
  printf 'begin;\n%sselect coalesce(string_agg(id, %s order by id), %s) from "UserRole";\ncommit;\n' \
    "$sets" "'|'" "'none'" | APP "$(cat)"
}
lastline(){ printf '%s\n' "$1" | sed '/^$/d' | tail -n 1; }
try_write(){ # try_write <settings...> then the insert in TRY_SQL; prints accepted|refused
  local sets=""
  for kv in "$@"; do sets="${sets}select set_config('${kv%%=*}', '${kv#*=}', true);"$'\n'; done
  # rolled back on purpose: the insert is still checked by the policy, and the
  # rows it would have added do not leak into the reads that follow.
  printf 'begin;\n%s%s\nrollback;\n' "$sets" "$TRY_SQL" | APP "$(cat)" >"$W/w.out" 2>&1
  if grep -qi 'row-level security' "$W/w.out"; then printf 'refused'; else printf 'accepted'; fi
}

# ─── red: today's state on the host, before this migration has ever run ─────
check "unpatched: a tenant-bound request reads every tenant's assignments" \
  "ur-a|ur-b" "$(lastline "$(read_roles app.current_tenant_id=tenant-a)")"
check "unpatched: the login path reads every tenant's assignments" \
  "ur-a|ur-b" "$(lastline "$(read_roles app.auth_user_id=u-b)")"

# ─── apply the real file ───────────────────────────────────────────────────
OWNER -f "$MIGRATION" >"$W/apply.log" 2>&1 || { tail -5 "$W/apply.log" >&2; echo "FAIL migration did not apply"; exit 1; }
note "applied $(basename "$MIGRATION")"

# ─── green ─────────────────────────────────────────────────────────────────
check "patched: a tenant-bound read sees only its own tenant's assignments" \
  "ur-a" "$(lastline "$(read_roles app.current_tenant_id=tenant-a)")"
check "patched: a tenant bound together with another tenant's person reads only the tenant" \
  "ur-a" "$(lastline "$(read_roles app.current_tenant_id=tenant-a app.auth_user_id=u-b)")"
check "patched: the login path sees only the named person's assignments" \
  "ur-b" "$(lastline "$(read_roles app.auth_user_id=u-b)")"
check "patched: with nothing bound the table reads nothing" \
  "none" "$(lastline "$(read_roles)")"
check "patched: an email binding alone does not admit a role assignment" \
  "none" "$(lastline "$(read_roles app.auth_email=bob@b.test)")"

TRY_SQL='insert into "UserRole" values ('"'"'ur-x'"'"','"'"'u-b'"'"','"'"'r-b'"'"');'
check "patched: a write for another tenant's user is refused" \
  "refused" "$(try_write app.current_tenant_id=tenant-a)"
TRY_SQL='insert into "UserRole" values ('"'"'ur-y'"'"','"'"'u-a'"'"','"'"'r-a'"'"');'
check "patched: a write inside the bound tenant is accepted" \
  "accepted" "$(try_write app.current_tenant_id=tenant-a)"
check "patched: the login path cannot write a role assignment" \
  "refused" "$(try_write app.auth_user_id=u-b)"

# The write paths that exist, as they run: all three bind the tenant first.
TRY_SQL='insert into "UserRole" values ('"'"'ur-z'"'"','"'"'u-a'"'"','"'"'r-a'"'"');'
check "patched: the default-role insert on first login still works" \
  "accepted" "$(try_write app.current_tenant_id=tenant-a app.current_user_id=u-a)"
check "patched: invitation acceptance (tenant bound, user created inside it) still works" \
  "accepted" "$(try_write app.current_tenant_id=tenant-a app.invite_token=hash-a)"

# ─── the other four tables keep working on their own settings ──────────────
check "patched: a refresh-token read still finds its session" \
  "s-b" "$(lastline "$(printf 'begin;\nselect set_config(%s,%s,true);\nselect coalesce(string_agg(id, %s), %s) from "Session";\ncommit;\n' "'app.session_token'" "'tok-b'" "'|'" "'none'" | APP "$(cat)")")"
check "patched: the MFA challenge reads only the named person's configuration" \
  "m-b" "$(lastline "$(printf 'begin;\nselect set_config(%s,%s,true);\nselect coalesce(string_agg(id, %s), %s) from "MfaConfiguration";\ncommit;\n' "'app.auth_user_id'" "'u-b'" "'|'" "'none'" | APP "$(cat)")")"
check "patched: the workspace-slug read still finds the tenant it names" \
  "tenant-b" "$(lastline "$(printf 'begin;\nselect set_config(%s,%s,true);\nselect coalesce(string_agg(id, %s), %s) from "Tenant";\ncommit;\n' "'app.workspace_slug'" "'b'" "'|'" "'none'" | APP "$(cat)")")"

# ─── shape ─────────────────────────────────────────────────────────────────
check "the five tables carry fifteen policies between them" "15" \
  "$(OWNER -tA -c "select count(*) from pg_policies where schemaname='public' and tablename in ('Tenant','Session','PasswordReset','MfaConfiguration','UserRole')")"
check "every one of the five has RLS switched on" "5" \
  "$(OWNER -tA -c "select count(*) from pg_class where relname in ('Tenant','Session','PasswordReset','MfaConfiguration','UserRole') and relrowsecurity")"
check "no policy here reads the cross-tenant hatch apply-rls.sh fails on" "0" \
  "$(OWNER -tA -c "select count(*) from pg_policies where schemaname='public' and coalesce(qual,'')||coalesce(with_check,'') like '%nexus_cross_tenant%'")"
check "the UserRole tenant arm is scoped through the parent, not a column of its own" "1" \
  "$(OWNER -tA -c "select count(*) from pg_policies where tablename='UserRole' and policyname='user_role_tenant' and qual like '%FROM \"User\"%'")"

OWNER -f "$MIGRATION" >"$W/apply2.log" 2>&1 && rc=0 || rc=1
check "a second run succeeds (the file says it is idempotent)" "0" "$rc"
[ "$rc" -eq 0 ] || tail -5 "$W/apply2.log" >&2

# ─── which semantics the EXISTS gets, measured rather than assumed ─────────
# Drop the parent's own tenant policy and re-read: if the subquery inside the
# UserRole policy is evaluated with the caller's policies applied, the read now
# finds nothing; if it runs as the table owner, it still finds ur-a.
OWNER -c 'DROP POLICY tenant_isolation ON "User"' >/dev/null 2>&1 || true
sem="$(lastline "$(read_roles app.current_tenant_id=tenant-a)")"
OWNER -c 'CREATE POLICY tenant_isolation ON "User" USING ("tenantId" = nexus_current_tenant())' >/dev/null 2>&1 || true
case "$sem" in
  ur-a) note "the EXISTS inside a policy runs as the table owner: the parent's own policies do not filter it (measured with the parent's tenant policy dropped)" ;;
  none) note "the EXISTS inside a policy is filtered by the parent's policies: the parent row must be visible to the caller for the child row to be (measured with the parent's tenant policy dropped)" ;;
  *)    note "unexpected result with the parent's tenant policy dropped: $sem" ;;
esac
OWNER -c 'ALTER TABLE "User" FORCE ROW LEVEL SECURITY' >/dev/null 2>&1
check "patched: the tenant arm still isolates with FORCE on the parent table" \
  "ur-a" "$(lastline "$(read_roles app.current_tenant_id=tenant-a)")"
OWNER -c 'ALTER TABLE "User" NO FORCE ROW LEVEL SECURITY' >/dev/null 2>&1

printf '\n%d checks, %d failed\n' "$CHECKS" "$FAILS"
[ "$FAILS" -eq 0 ]
