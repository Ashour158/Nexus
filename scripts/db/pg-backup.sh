#!/usr/bin/env bash
# Postgres snapshot + verification for a Nexus release.
#
# Dumps every application database with pg_dump -Fc, then (by default) restores
# each dump into a scratch database and records the exact per-table row counts.
# The row counts in the manifest therefore describe the artifact, not the live
# server, so a later restore drill can prove the artifact is intact even though
# the application kept writing.
#
# This is the pre-deploy safety net: it is fast (Postgres only, no ClickHouse /
# MinIO / Meilisearch) and it is what a failed migration is restored from. The
# nightly full-stack backup is scripts/nexus-backup.sh and is unaffected.
#
#   scripts/db/pg-backup.sh                       # auto-detect connection
#   scripts/db/pg-backup.sh --label pre-deploy
#   PGHOST=db.internal PGPORT=25060 PGUSER=backup PGPASSWORD=... \
#     scripts/db/pg-backup.sh --mode tcp
#
# Connection modes:
#   tcp        use PGHOST/PGPORT/PGUSER/PGPASSWORD (direct managed Postgres).
#              Never point this at PgBouncer: pg_dump needs a direct connection.
#   container  run pg_dump inside the compose `postgres` service.
#   auto       tcp when PGHOST is set, otherwise container.
#
# Exit codes: 0 snapshot written and verified, 1 failure (no usable artifact).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/../prod/lib.sh"

nexus_load_runtime_settings

# The dotenv wins for both of these: they describe the host, and an operator who
# sets them in the runtime dotenv expects them honoured. The environment is the
# fallback for a one-off invocation.
OUT_ROOT="$(dotenv_value PG_SNAPSHOT_DIR "$NEXUS_ENV_FILE" 2>/dev/null || true)"
OUT_ROOT="${OUT_ROOT:-${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}}"
LABEL="manual"
MODE="${PG_MODE:-auto}"
VERIFY=1
KEEP="$(dotenv_value PG_SNAPSHOT_KEEP "$NEXUS_ENV_FILE" 2>/dev/null || true)"
KEEP="${KEEP:-${PG_SNAPSHOT_KEEP:-5}}"

usage() { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out) OUT_ROOT="${2:-}"; shift 2 ;;
    --label) LABEL="${2:-manual}"; shift 2 ;;
    --mode) MODE="${2:-auto}"; shift 2 ;;
    --no-verify) VERIFY=0; shift ;;
    --keep) KEEP="${2:-5}"; shift 2 ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

case "$LABEL" in
  *[!A-Za-z0-9._-]*) die "label must be alphanumeric with . _ - only: $LABEL" ;;
esac

nexus_cd_repo

case "$MODE" in
  auto)
    if [ -n "${PGHOST:-}" ]; then MODE=tcp; else MODE=container; fi
    ;;
  tcp|container) ;;
  *) die "--mode must be auto, tcp or container" ;;
esac

if [ "$MODE" = "tcp" ]; then
  : "${PGHOST:?PGHOST is required in tcp mode}"
  PGUSER="${PGUSER:-nexus}"
  PGPORT="${PGPORT:-5432}"
  [ "$PGPORT" != "6432" ] || die "PGPORT=6432 is PgBouncer; pg_dump needs the direct Postgres port"
  command -v pg_dump >/dev/null 2>&1 || die "pg_dump is required in tcp mode"
  command -v psql >/dev/null 2>&1 || die "psql is required in tcp mode"
  export PGHOST PGPORT PGUSER
  if [ -n "${PGPASSWORD:-}" ]; then export PGPASSWORD; fi
fi

# ─── connection primitives ──────────────────────────────────────────────────
run_psql() {
  # $1 = database, rest = args
  local db="$1"; shift
  if [ "$MODE" = "tcp" ]; then
    psql -X -q -A -t -d "$db" "$@"
  else
    nexus_compose exec -T postgres \
      psql -X -q -U nexus -A -t -d "$db" "$@"
  fi
}

dump_db() {
  # $1 = database, $2 = output file
  if [ "$MODE" = "tcp" ]; then
    pg_dump -Fc -d "$1" -f "$2"
  else
    nexus_compose exec -T postgres \
      pg_dump -U nexus -Fc -d "$1" > "$2"
  fi
}

restore_db() {
  # $1 = dump file, $2 = target database
  if [ "$MODE" = "tcp" ]; then
    pg_restore --no-owner --no-privileges -d "$2" < "$1"
  else
    nexus_compose exec -T postgres \
      pg_restore -U nexus --no-owner --no-privileges -d "$2" < "$1"
  fi
}

table_rows_sql() {
  cat <<'SQL'
with tables as (
  select n.nspname as schema_name, c.relname as table_name
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r','p')
    and n.nspname not in ('pg_catalog','information_schema')
    and n.nspname not like 'pg_toast%'
    and n.nspname not like 'pg_temp%'
), counts as (
  select format('%I.%I', schema_name, table_name) as table_name,
         (xpath('/row/c/text()', query_to_xml(
            format('select count(*) as c from %I.%I', schema_name, table_name),
            false, true, '')))[1]::text::bigint as rows
  from tables
)
select coalesce(jsonb_agg(jsonb_build_object('table', table_name, 'rows', rows) order by table_name), '[]'::jsonb) from counts;
SQL
}

count_rows() {
  run_psql "$1" -c "$(table_rows_sql)"
}

# ─── preconditions ──────────────────────────────────────────────────────────
STEP_START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_ID="pg-${LABEL}-${STAMP}"
OUT="$OUT_ROOT/$BACKUP_ID"
SCRATCH_PREFIX="nexus_verify_$(printf '%s' "$STAMP" | tr -d 'Z')"

step "postgres snapshot ($MODE) → $OUT"
mkdir -p "$OUT"
umask 077

SERVER_VERSION="$(run_psql postgres -c 'show server_version' 2>/dev/null || true)"
[ -n "$SERVER_VERSION" ] || die "cannot connect to Postgres ($MODE mode); no snapshot taken"

DATABASES="$(run_psql postgres -c "select datname from pg_database where not datistemplate and datallowconn and datname not like 'nexus_verify_%' and datname not like 'nexus_drill_%' order by 1" 2>/dev/null)"
[ -n "$DATABASES" ] || die "no application databases found; refusing to write an empty snapshot"
ok "$(printf '%s\n' "$DATABASES" | grep -c .) databases, server $SERVER_VERSION"

CREATEDB_OK=0
if [ "$(run_psql postgres -c 'select rolcreatedb from pg_roles where rolname = current_user' 2>/dev/null)" = "t" ]; then
  CREATEDB_OK=1
fi
if [ "$VERIFY" -eq 1 ] && [ "$CREATEDB_OK" -ne 1 ]; then
  warn "the backup role cannot create databases, so dumps cannot be restore-verified here."
  warn "snapshot will be recorded as unverified. Grant CREATEDB to the backup role to close this gap."
  VERIFY=0
fi

SCRATCH_DBS=""
cleanup() {
  for db in $SCRATCH_DBS; do
    run_psql postgres -c "drop database if exists \"$db\"" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT INT TERM

# ─── dump + verify ──────────────────────────────────────────────────────────
# Cluster globals: roles and their passwords. A database dump carries the GRANTs
# but not the roles those grants name, so an artifact without this cannot be
# restored onto an empty server: every GRANT fails with `role "nexus_app" does
# not exist`, and the data still lands, which is the worst possible outcome.
log "dumping cluster globals (roles and their passwords)"
if [ "$MODE" = "tcp" ]; then
  PGDATABASE=postgres pg_dumpall --globals-only > "$OUT/globals.sql" || die "pg_dumpall --globals-only failed"
else
  nexus_compose exec -T postgres pg_dumpall -U nexus --globals-only > "$OUT/globals.sql" || die "pg_dumpall --globals-only failed"
fi
[ -s "$OUT/globals.sql" ] || die "globals dump is empty"
grep -qE '^CREATE ROLE' "$OUT/globals.sql" \
  || die "globals.sql carries no CREATE ROLE: the artifact would not restore the roles its grants name"
ok "globals: $(grep -cE '^CREATE ROLE' "$OUT/globals.sql") roles"

printf '[' > "$OUT/manifest.json"
FIRST=1
FAILED=0
for db in $DATABASES; do
  case "$db" in
    *[!A-Za-z0-9_.-]*) die "refusing unsafe database name from server inventory: $db" ;;
  esac
  dump="$OUT/${db}.dump"
  log "  dumping $db"
  if ! dump_db "$db" "$dump"; then
    fail "pg_dump failed for $db"
    FAILED=1
    break
  fi
  [ -s "$dump" ] || { fail "empty dump for $db"; FAILED=1; break; }
  bytes="$(wc -c < "$dump" | tr -d ' ')"
  sha="$(sha256sum "$dump" | awk '{print $1}')"

  rows="[]"
  verified=false
  if [ "$VERIFY" -eq 1 ]; then
    scratch="${SCRATCH_PREFIX}_${db}"
    case "$scratch" in *[!A-Za-z0-9_]*) die "unsafe scratch database name: $scratch" ;; esac
    run_psql postgres -c "create database \"$scratch\"" >/dev/null || die "cannot create scratch database $scratch"
    SCRATCH_DBS="$SCRATCH_DBS $scratch"
    # pg_restore emits warnings for extensions/ownership it cannot set; only a
    # non-zero exit is a real failure.
    if ! restore_db "$dump" "$scratch" 2>"$OUT/${db}.restore.log"; then
      fail "the dump for $db cannot be restored into a scratch database — this artifact is not usable"
      printf '%s\n' "see $OUT/${db}.restore.log" >&2
      FAILED=1
      break
    fi
    rows="$(count_rows "$scratch")"
    [ -n "$rows" ] || { fail "could not count rows in the restored copy of $db"; FAILED=1; break; }
    verified=true
    run_psql postgres -c "drop database \"$scratch\"" >/dev/null || warn "could not drop scratch database $scratch"
    SCRATCH_DBS="$(printf '%s' "$SCRATCH_DBS" | sed "s/ $scratch//")"
    rm -f "$OUT/${db}.restore.log"
  fi

  [ "$FIRST" -eq 1 ] || printf ',' >> "$OUT/manifest.json"
  FIRST=0
  jq -nc \
    --arg name "$db" \
    --arg file "${db}.dump" \
    --arg sha "$sha" \
    --argjson bytes "$bytes" \
    --argjson verified "$verified" \
    --argjson rows "$rows" \
    '{name:$name,dump_file:$file,sha256:$sha,bytes:$bytes,verified:$verified,table_rows:$rows}' \
    >> "$OUT/manifest.json"
  ok "$db: ${bytes} bytes, $(printf '%s' "$rows" | jq 'length') tables, verified=$verified"
done
printf ']' >> "$OUT/manifest.json"

if [ "$FAILED" -ne 0 ]; then
  # A partial snapshot is worse than none: it looks like a rollback target.
  rm -rf "$OUT"
  die "snapshot failed; partial output removed so nothing can be mistaken for a usable restore point"
fi

END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
jq -n \
  --arg id "$BACKUP_ID" \
  --arg lbl "$LABEL" \
  --arg mode "$MODE" \
  --arg server "$SERVER_VERSION" \
  --arg started "$STEP_START" \
  --arg ended "$END" \
  --arg host "$(hostname 2>/dev/null || echo unknown)" \
  --arg gsha "$(sha256sum "$OUT/globals.sql" | awk '{print $1}')" \
  --arg vmode "$([ "$VERIFY" -eq 1 ] && echo same-cluster-integrity || echo none)" \
  --slurpfile dbs "$OUT/manifest.json" \
  '{backup_id:$id,label:$lbl,mode:$mode,server_version:$server,host:$host,started_at_utc:$started,ended_at_utc:$ended,complete:true,globals:{file:"globals.sql",sha256:$gsha},verify_mode:$vmode,databases:$dbs[0]}' \
  > "$OUT/manifest.full.json"
mv "$OUT/manifest.full.json" "$OUT/manifest.json"

jq -e '.complete == true and (.databases | length > 0)' "$OUT/manifest.json" >/dev/null \
  || die "manifest is not complete"

# Keep a bounded number of snapshots. Never delete the one just written.
if [ "${KEEP:-0}" -gt 0 ]; then
  ls -1dt "$OUT_ROOT"/pg-* 2>/dev/null | tail -n +$((KEEP + 1)) | while IFS= read -r old; do
    [ "$old" = "$OUT" ] && continue
    case "$old" in "$OUT_ROOT"/pg-*) rm -rf "$old" ;; esac
  done
fi

if [ "$VERIFY" -eq 1 ]; then
  warn "restore-verify above ran on the SOURCE cluster with --no-owner --no-privileges:"
  warn "it proves the dump is readable and complete, NOT that the roles and grants"
  warn "restore. Only scripts/db/pg-restore-drill.sh proves that, into a scratch cluster."
fi

step "snapshot complete"
printf '  artifact: %s\n' "$OUT"
printf '  manifest: %s\n' "$OUT/manifest.json"
printf '  verify:   %s\n' "$([ "$VERIFY" -eq 1 ] && echo 'restored into scratch and row-counted' || echo 'NOT verified (role cannot create databases)')"
printf '  restore:  scripts/db/pg-restore-drill.sh --dir %s\n' "$OUT"
