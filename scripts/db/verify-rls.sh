#!/usr/bin/env bash
# =============================================================================
# Prove, against a real PostgreSQL server, that tenant isolation and audit
# immutability actually work.
#
#   scripts/db/verify-rls.sh --admin-url postgres://nexus:nexus@localhost:5432/postgres
#
# It creates a throwaway database, builds a two-table schema shaped like the CRM
# ("Contact" and "AuditLog", both with a tenantId), applies the real migrations
# from infrastructure/postgres/migrations, then runs assertions AS A
# NON-SUPERUSER, NON-OWNER ROLE — which is the only configuration where row
# level security is evaluated at all.
#
# Every assertion prints PASS or FAIL. Any FAIL exits non-zero, so this is safe
# to gate a deploy on.
# =============================================================================
set -euo pipefail

ADMIN_URL="${NEXUS_RLS_ADMIN_URL:-}"
KEEP=0
MIGRATIONS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/infrastructure/postgres/migrations"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --admin-url) [ "$#" -ge 2 ] || die "--admin-url needs a URL"; ADMIN_URL="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$ADMIN_URL" ] || die "no admin URL (--admin-url postgres://user:pw@host:5432/postgres)"
command -v psql >/dev/null 2>&1 || die "psql not found"

DB="nexus_rls_verify_$$"
APP_ROLE="nexus_verify_app_$$"
FAILURES=0
PASSES=0

# Build a URL for a different database on the same server. Works for both
# `postgres://user:pw@host:5432/db` and socket forms
# `postgresql://user:@/db?host=/tmp/pgdata`.
with_db() {
  local url="$1" db="$2" base query prefix
  base="${url%%\?*}"
  query=""
  case "$url" in *\?*) query="?${url#*\?}" ;; esac
  prefix="${base%/*}"
  printf '%s/%s%s' "$prefix" "$db" "$query"
}

DB_URL="$(with_db "$ADMIN_URL" "$DB")"
admin() { psql -d "$DB_URL" -v ON_ERROR_STOP=1 -q "$@"; }
admin_server() { psql -d "$ADMIN_URL" -v ON_ERROR_STOP=1 -q "$@"; }

cleanup() {
  if [ "$KEEP" -eq 0 ]; then
    admin_server -c "DROP DATABASE IF EXISTS \"$DB\"" >/dev/null 2>&1 || true
    admin_server -c "DROP ROLE IF EXISTS \"$APP_ROLE\"" >/dev/null 2>&1 || true
  else
    printf 'kept database %s and role %s for inspection\n' "$DB" "$APP_ROLE"
  fi
}
trap cleanup EXIT

pass() { PASSES=$((PASSES + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAILURES=$((FAILURES + 1)); printf 'FAIL  %s\n' "$1"; }

# Run SQL in the throwaway DB as the non-privileged role, optionally scoped to a
# tenant. `SET LOCAL ROLE` is what makes RLS apply: policies are evaluated
# against the current role, and the admin role here is a superuser.
#
# Each statement is its own `-c`: psql runs them in one session, so the explicit
# BEGIN holds until COMMIT, and the SELECT still prints its result (a single -c
# with several statements only prints the last one).
as_app() {
  local tenant="$1"; shift
  local sql="$1"
  local extra="${2:-}"
  local args=(-v ON_ERROR_STOP=1 -q -tA -c "BEGIN" -c "SET LOCAL ROLE \"$APP_ROLE\"")
  if [ -n "$tenant" ]; then
    args+=(-c "SET LOCAL app.current_tenant_id = '$tenant'")
  fi
  if [ -n "$extra" ]; then
    args+=(-c "$extra")
  fi
  args+=(-c "$sql" -c "COMMIT")
  psql -d "$DB_URL" "${args[@]}"
}

as_app_may_fail() {
  local tenant="$1"; shift
  local sql="$1"
  local extra="${2:-}"
  local args=(-v ON_ERROR_STOP=1 -q -tA -c "BEGIN" -c "SET LOCAL ROLE \"$APP_ROLE\"")
  if [ -n "$tenant" ]; then
    args+=(-c "SET LOCAL app.current_tenant_id = '$tenant'")
  fi
  if [ -n "$extra" ]; then
    args+=(-c "$extra")
  fi
  args+=(-c "$sql" -c "COMMIT")
  psql -d "$DB_URL" "${args[@]}" 2>/dev/null
}

printf 'building %s\n' "$DB"
admin_server -c "CREATE DATABASE \"$DB\"" >/dev/null

# Schema shaped like the real one: a tenant-scoped business table and the audit
# table (userId nullable, as in auth-service's Prisma model with onDelete:SetNull).
admin -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE "Contact" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  name text NOT NULL
);
CREATE TABLE "AuditLog" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  action text NOT NULL,
  "userId" text,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE "SchemaMigration" (
  id text PRIMARY KEY,
  name text NOT NULL
);
INSERT INTO "Contact" (id, "tenantId", name) VALUES
  ('c-a1', 'tenant-a', 'a-visible'),
  ('c-b1', 'tenant-b', 'b-secret');
INSERT INTO "AuditLog" (id, "tenantId", action, "userId") VALUES
  ('log-1', 'tenant-a', 'deal.updated', 'user-1');
INSERT INTO "SchemaMigration" (id, name) VALUES ('m1', 'baseline');
SQL

printf 'creating non-owner role %s (before the migrations that name it)\n' "$APP_ROLE"
# The role is created BEFORE the migrations, and that is production's order too:
# the isolation migration binds every policy TO the application role, so a
# database that has never been deployed to fails at 'role "nexus_app" does not
# exist' unless the role is there first (scripts/db/apply-rls.sh installs
# INSTALL_ROLE before INSTALL_COMMON).
admin_server -c "CREATE ROLE \"$APP_ROLE\" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE" >/dev/null

printf 'applying migrations\n'
# The removal migration is listed last and is not optional: the first one installs
# the cross-tenant disjunct into every policy, and this one takes it out. A run
# that applied only the first would still assert the escape hatch works, and would
# report PASS for a mechanism this repository has removed.
for migration in \
  "$MIGRATIONS_DIR/20261210110000_tenant_functions.sql" \
  "$MIGRATIONS_DIR/20261210120000_tenant_isolation_rls.sql" \
  "$MIGRATIONS_DIR/20261210120100_audit_log_immutability.sql" \
  "$MIGRATIONS_DIR/20261211180000_remove_cross_tenant_escape_hatch.sql"; do
  [ -f "$migration" ] || die "missing migration: $migration"
  PGOPTIONS="-c nexus.force_rls=on" psql -d "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$migration" >/dev/null
  printf '  %s\n' "$(basename "$migration")"
done

admin -v ON_ERROR_STOP=1 -q <<SQL
GRANT USAGE ON SCHEMA public TO "$APP_ROLE";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "$APP_ROLE";
SQL

printf '\nassertions (as %s, a non-superuser non-owner role)\n' "$APP_ROLE"

out="$(as_app tenant-a 'SELECT count(*) FROM "Contact"')"
[ "$out" = "1" ] && pass "scoped read returns only the tenant's row (1)" || fail "scoped read returned $out, expected 1"

out="$(as_app '' 'SELECT count(*) FROM "Contact"')"
[ "$out" = "0" ] && pass "unscoped read returns zero rows (fail-closed)" || fail "unscoped read returned $out, expected 0"

if as_app_may_fail tenant-a "INSERT INTO \"Contact\" (id, \"tenantId\", name) VALUES ('c-x', 'tenant-b', 'smuggled')" >/dev/null; then
  fail "cross-tenant INSERT was allowed"
else
  pass "cross-tenant INSERT rejected by the policy"
fi

if as_app_may_fail tenant-a "INSERT INTO \"Contact\" (id, \"tenantId\", name) VALUES ('c-a2', 'tenant-a', 'own-row')" >/dev/null; then
  pass "own-tenant INSERT allowed"
else
  fail "own-tenant INSERT was rejected (policy too strict)"
fi

out="$(as_app tenant-a "WITH u AS (UPDATE \"Contact\" SET name = 'owned' WHERE name = 'b-secret' RETURNING 1) SELECT count(*) FROM u")"
[ "$out" = "0" ] && pass "cross-tenant UPDATE affects zero rows" || fail "cross-tenant UPDATE affected $out rows"

out="$(as_app_may_fail tenant-a 'SELECT count(*) FROM "Contact"' "SET LOCAL app.cross_tenant = 'on'")"
[ "$out" = "2" ] && pass "cross_tenant=on no longer widens: still this tenant's 2 rows" || fail "cross_tenant=on returned $out, expected 2 (3 would mean the removed flag still works)"

out="$(admin -tA -c "SELECT count(*) FROM pg_proc WHERE proname = 'nexus_cross_tenant'")"
[ "$out" = "0" ] && pass "nexus_cross_tenant() is gone from the database" || fail "nexus_cross_tenant() is still defined"

out="$(admin -tA -c "SELECT count(*) FROM pg_policies WHERE coalesce(qual, '') || coalesce(with_check, '') LIKE '%nexus_cross_tenant%'")"
[ "$out" = "0" ] && pass "no policy reads the cross-tenant flag" || fail "$out policy/policies still read nexus_cross_tenant()"

out="$(as_app_may_fail '' 'SELECT count(*) FROM "SchemaMigration"')"
[ "$out" = "1" ] && pass "non-tenant table left usable" || fail "non-tenant table returned $out, expected 1"

if as_app_may_fail tenant-a "UPDATE \"AuditLog\" SET action = 'deal.deleted' WHERE id = 'log-1'" >/dev/null; then
  fail "audit UPDATE of a stored value was allowed"
else
  pass "audit UPDATE of a stored value rejected"
fi

if as_app_may_fail tenant-a "DELETE FROM \"AuditLog\" WHERE id = 'log-1'" >/dev/null; then
  fail "audit DELETE was allowed"
else
  pass "audit DELETE rejected"
fi

if as_app_may_fail tenant-a "UPDATE \"AuditLog\" SET \"userId\" = NULL WHERE id = 'log-1'" >/dev/null; then
  pass "audit PII nulling allowed (GDPR erasure still works)"
else
  fail "audit PII nulling was rejected (GDPR erasure would break)"
fi

out="$(admin -tA -c 'SELECT count(*) FROM "Contact"')"
[ "$out" = "3" ] && pass "superuser bypasses RLS as expected (3 rows) — app must not use a superuser role" || fail "superuser saw $out rows, expected 3"

printf '\n%d passed, %d failed\n' "$PASSES" "$FAILURES"
[ "$FAILURES" -eq 0 ] || exit 1
