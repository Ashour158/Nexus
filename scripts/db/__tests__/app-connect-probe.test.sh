#!/usr/bin/env bash
# Tests for scripts/db/app-connect-probe.sh.
#
# Not coverage. Each case is a way a restore can look healthy and be unusable:
# the role cannot get in, the role gets in and is refused, the role gets in and
# sees nothing, the role gets in and sees part of the tenant's data, and a
# database with no tenant-scoped table at all. A probe that goes green for any
# of those is worse than no probe, because it is a green someone quotes.
#
# Needs a real Postgres (initdb, pg_ctl, psql). Set PG_BINDIR if they are not on
# PATH. No docker, no network.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_DIR="$(cd "$HERE/.." && pwd)"
PROBE="$DB_DIR/app-connect-probe.sh"

[ -f "$PROBE" ] || { printf 'FAIL probe not found: %s\n' "$PROBE" >&2; exit 1; }

# ─── find the server binaries ───────────────────────────────────────────────
if [ -n "${PG_BINDIR:-}" ]; then PATH="$PG_BINDIR:$PATH"; fi
for d in /usr/lib/postgresql/14/bin /usr/lib/postgresql/15/bin /usr/lib/postgresql/16/bin /usr/local/pgsql/bin; do
  [ -x "$d/initdb" ] && PATH="$d:$PATH"
done
missing=""
for c in initdb pg_ctl psql; do
  command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
done
if [ -n "$missing" ]; then
  printf 'FAIL no Postgres server binaries on PATH (missing:%s). Set PG_BINDIR.\n' "$missing" >&2
  exit 1
fi

CHECKS=0
FAILS=0
check() { # check <name> <expected> <actual>
  CHECKS=$((CHECKS + 1))
  if [ "$2" = "$3" ]; then
    printf 'ok   %s\n' "$1"
  else
    printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3" >&2
    FAILS=$((FAILS + 1))
  fi
}
check_contains() { # check_contains <name> <needle> <haystack>
  CHECKS=$((CHECKS + 1))
  case "$3" in
    *"$2"*) printf 'ok   %s\n' "$1" ;;
    *) printf 'FAIL %s\n       expected to contain: %s\n       actual: %s\n' "$1" "$2" "$3" >&2
       FAILS=$((FAILS + 1)) ;;
  esac
}

WORK="$(mktemp -d)"
PORT=$(( 55500 + (RANDOM % 400) ))
DATA="$WORK/data"
PGUP=0
stop_cluster() {
  if [ "$PGUP" -eq 1 ]; then
    pg_ctl -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
    PGUP=0
  fi
  rm -rf "$WORK"
}
trap stop_cluster EXIT INT TERM

# ─── a cluster shaped like a restored one: no app role until globals land ────
initdb -D "$DATA" -U nexus --auth=trust -E UTF8 >"$WORK/initdb.log" 2>&1 || {
  tail -n 5 "$WORK/initdb.log" >&2; printf 'FAIL initdb\n' >&2; exit 1; }
# One scram line for the application role, so a wrong password is actually
# rejected. The rest of the cluster stays trust: the drill's own connections are
# the superuser and must not need a password.
printf 'host all nexus_app 127.0.0.1/32 scram-sha-256\n' | cat - "$DATA/pg_hba.conf" > "$WORK/hba" && mv "$WORK/hba" "$DATA/pg_hba.conf"
pg_ctl -D "$DATA" -o "-p $PORT -c listen_addresses=127.0.0.1 -k $WORK" -l "$WORK/server.log" start >/dev/null 2>&1 || {
  tail -n 5 "$WORK/server.log" >&2; printf 'FAIL could not start the scratch cluster\n' >&2; exit 1; }
PGUP=1

su_psql() { psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PORT" -U nexus "$@"; }

su_psql -d postgres <<'SQL' >/dev/null
create role nexus_app login password 'app-password';
create database probe;
SQL

su_psql -d probe <<'SQL' >/dev/null
create table "Ticket"("id" int primary key, "tenantId" text not null);
insert into "Ticket" values (1,'tenant-a'),(2,'tenant-a'),(3,'tenant-a'),(4,'tenant-b'),(5,'tenant-b');
create function nexus_current_tenant() returns text language sql stable
  as $$ select nullif(current_setting('app.current_tenant_id', true), '') $$;
alter table "Ticket" enable row level security;
alter table "Ticket" force row level security;
create policy tenant_isolation on "Ticket" using ("tenantId" = nexus_current_tenant());
grant select on "Ticket" to nexus_app;
SQL

probe() { # probe [password]
  NEXUS_PROBE_PASSWORD="${1:-app-password}" \
    "$PROBE" --host 127.0.0.1 --port "$PORT" --db probe --role nexus_app --owner nexus 2>"$WORK/probe.err"
}
state_of() { printf '%s' "$1" | sed -n 's/.*"state":"\([a-z_]*\)".*/\1/p'; }

# 1. the healthy case
OUT="$(probe)"; RC=$?
check "healthy: exit 0" "0" "$RC"
check "healthy: state ok" "ok" "$(state_of "$OUT")"
check "healthy: reads the tenant's 3 rows" "3" "$(printf '%s' "$OUT" | sed -n 's/.*"app_rows":\([0-9]*\).*/\1/p')"
check "healthy: owner sees the same 3" "3" "$(printf '%s' "$OUT" | sed -n 's/.*"owner_rows":\([0-9]*\).*/\1/p')"

# 2. the role cannot authenticate
OUT="$(probe wrong-password)"; RC=$?
check "bad password: exit 3" "3" "$RC"
check "bad password: state not_connected" "not_connected" "$(state_of "$OUT")"
check_contains "bad password: names authentication" "authentication failed" "$OUT"

# 3. the role authenticates and is refused
su_psql -d probe -c 'revoke select on "Ticket" from nexus_app' >/dev/null
OUT="$(probe)"; RC=$?
check "no privilege: exit 2" "2" "$RC"
check "no privilege: state not_permitted" "not_permitted" "$(state_of "$OUT")"
check_contains "no privilege: names permission denied" "permission denied" "$OUT"
su_psql -d probe -c 'grant select on "Ticket" to nexus_app' >/dev/null

# 4. the policy reads the wrong setting: connects, sees nothing, and the row
#    count on its own would have called that a healthy restore
su_psql -d probe <<'SQL' >/dev/null
drop policy tenant_isolation on "Ticket";
create policy tenant_isolation on "Ticket"
  using ("tenantId" = nullif(current_setting('app.current_tenant', true), ''));
SQL
OUT="$(probe)"; RC=$?
check "wrong setting: exit 1" "1" "$RC"
check "wrong setting: state read_nothing" "read_nothing" "$(state_of "$OUT")"
check "wrong setting: app_rows 0" "0" "$(printf '%s' "$OUT" | sed -n 's/.*"app_rows":\([0-9]*\).*/\1/p')"
check "wrong setting: owner still 3" "3" "$(printf '%s' "$OUT" | sed -n 's/.*"owner_rows":\([0-9]*\).*/\1/p')"

# 5. the policy is right but part of the tenant's data is unreachable
su_psql -d probe <<'SQL' >/dev/null
drop policy tenant_isolation on "Ticket";
create policy tenant_isolation on "Ticket"
  using ("tenantId" = nexus_current_tenant() and "id" <> 1);
SQL
OUT="$(probe)"; RC=$?
check "short read: exit 1" "1" "$RC"
check "short read: state read_short" "read_short" "$(state_of "$OUT")"
check "short read: app_rows 2 of 3" "2" "$(printf '%s' "$OUT" | sed -n 's/.*"app_rows":\([0-9]*\).*/\1/p')"

# 6. nothing to probe: no tenant-scoped table, which must not read as a pass
su_psql -d probe -c 'alter table "Ticket" disable row level security' >/dev/null
OUT="$(probe)"; RC=$?
check "no RLS table: exit 4" "4" "$RC"
check "no RLS table: state not_probed" "not_probed" "$(state_of "$OUT")"
check_contains "no RLS table: says the tenant column exists but is not policied" \
  "have a tenantId column and none of them has row-level security" "$OUT"

# 7. a green names what it measured: a pass that does not say which table and
#    which tenant it read cannot be audited, and reads as "the database works"
su_psql -d probe <<'SQL' >/dev/null
alter table "Ticket" enable row level security;
drop policy tenant_isolation on "Ticket";
create policy tenant_isolation on "Ticket" using ("tenantId" = nexus_current_tenant());
SQL
OUT="$(probe)"; RC=$?
check "names its subject: exit 0" "0" "$RC"
check_contains "names its subject: table" '"table":"Ticket"' "$OUT"
check_contains "names its subject: tenant" '"tenant":"tenant-a"' "$OUT"

# 8. the binding has to be transaction-local, the way the services set it
check_contains "binds the tenant transaction-locally" ":'t', true" "$(cat "$PROBE")"

printf '\n%d checks, %d failed\n' "$CHECKS" "$FAILS"
[ "$FAILS" -eq 0 ] || exit 1
