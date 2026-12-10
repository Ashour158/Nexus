#!/usr/bin/env bash
# Restore drill for a Postgres snapshot: proves the artifact actually restores.
#
# Takes a snapshot directory written by scripts/db/pg-backup.sh, and for every
# database in its manifest:
#   1. re-checks the dump's sha256 against the manifest,
#   2. checks the archive listing is readable (pg_restore --list),
#   3. restores it into a scratch database (nexus_drill_*),
#   4. counts rows per table in the restored copy and compares them with the
#      counts recorded when the snapshot was taken.
#
# It never writes to a production database. It prints measured RPO (how old the
# snapshot is) and RTO (how long the restore took) and writes a JSON report.
#
#   scripts/db/pg-restore-drill.sh                       # newest snapshot
#   scripts/db/pg-restore-drill.sh --dir /var/backups/nexus/snapshots/pg-pre-deploy-...
#   scripts/db/pg-restore-drill.sh --keep                # leave scratch DBs for inspection
#
# Exit codes: 0 restored and matched, 1 mismatch or failure, 2 nothing to drill.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/../prod/lib.sh"

nexus_load_runtime_settings

OUT_ROOT="${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}"
MODE="${PG_MODE:-auto}"
DIR=""
KEEP=0
REPORT=""

usage() { sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --mode) MODE="${2:-auto}"; shift 2 ;;
    --report) REPORT="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo

case "$MODE" in
  auto) if [ -n "${PGHOST:-}" ]; then MODE=tcp; else MODE=container; fi ;;
  tcp|container) ;;
  *) die "--mode must be auto, tcp or container" ;;
esac

if [ "$MODE" = "tcp" ]; then
  : "${PGHOST:?PGHOST is required in tcp mode}"
  PGUSER="${PGUSER:-nexus}"
  PGPORT="${PGPORT:-5432}"
  command -v psql >/dev/null 2>&1 || die "psql is required in tcp mode"
  command -v pg_restore >/dev/null 2>&1 || die "pg_restore is required in tcp mode"
  export PGHOST PGPORT PGUSER
  if [ -n "${PGPASSWORD:-}" ]; then export PGPASSWORD; fi
fi

if [ -z "$DIR" ]; then
  DIR="$(ls -1dt "$OUT_ROOT"/pg-* 2>/dev/null | head -n1 || true)"
  [ -n "$DIR" ] || die "no snapshot found under $OUT_ROOT; take one with scripts/db/pg-backup.sh" 2
fi
[ -d "$DIR" ] || die "snapshot directory does not exist: $DIR" 2
MANIFEST="$DIR/manifest.json"
[ -f "$MANIFEST" ] || die "no manifest.json in $DIR" 2
jq -e '.complete == true' "$MANIFEST" >/dev/null || die "manifest in $DIR is not marked complete" 2

run_psql() {
  local db="$1"; shift
  if [ "$MODE" = "tcp" ]; then
    psql -X -q -A -t -d "$db" "$@"
  else
    nexus_compose exec -T postgres \
      psql -X -q -U nexus -A -t -d "$db" "$@"
  fi
}

restore_db() {
  if [ "$MODE" = "tcp" ]; then
    pg_restore --no-owner --no-privileges -d "$2" < "$1"
  else
    nexus_compose exec -T postgres \
      pg_restore -U nexus --no-owner --no-privileges -d "$2" < "$1"
  fi
}

# ─── the scratch CLUSTER the drill restores into ─────────────────────────────
# A scratch database on the SOURCE server already has the roles the dump's
# GRANTs name, and `--no-owner --no-privileges` skips the grants entirely, so
# that shape of drill proves the bytes and calls it verified. It cannot fail for
# the reason a real restore fails: `role "nexus_app" does not exist`. The drill
# therefore restores into an empty cluster that has no roles and no grants until
# the artifact supplies them.
SCRATCH_PORT="${SCRATCH_PORT:-55499}"
SCRATCH_UP=0
SCRATCH_DATA=""
SCRATCH_EXEC=()

scratch_bin() {
  if [ "${#SCRATCH_EXEC[@]}" -gt 0 ]; then
    printf '%s' "${SCRATCH_EXEC[*]} $1"
  else
    if [ -n "${PG_BINDIR:-}" ]; then PATH="$PG_BINDIR:$PATH"; fi
    command -v "$1" >/dev/null 2>&1 \
      || { printf 'ERROR: %s not found on PATH: the drill needs a real Postgres to restore into (set PG_BINDIR, or run it where the postgres server binaries are)\n' "$1" >&2; exit 1; }
    command -v "$1"
  fi
}

scratch_provision() {
  if [ "$MODE" = "container" ]; then
    SCRATCH_EXEC=(nexus_compose exec -T postgres)
    SCRATCH_DATA="/tmp/nexus-drill-$$"
  else
    SCRATCH_DATA="$WORK/scratch-cluster"
  fi
  SCRATCH_INITDB="$(scratch_bin initdb)" || die "no initdb available for the scratch cluster"
  SCRATCH_PGCTL="$(scratch_bin pg_ctl)" || die "no pg_ctl available for the scratch cluster"
  $SCRATCH_INITDB -D "$SCRATCH_DATA" -U nexus --auth=trust -E UTF8 >"$WORK/initdb.log" 2>&1 \
    || { tail -n 5 "$WORK/initdb.log" >&2; die "initdb failed for the scratch cluster"; }
  $SCRATCH_PGCTL -D "$SCRATCH_DATA" -o "-p $SCRATCH_PORT -c listen_addresses=127.0.0.1 -k /tmp" -l "$WORK/scratch.log" start >/dev/null 2>&1 \
    || { tail -n 5 "$WORK/scratch.log" >&2; die "could not start the scratch cluster on port $SCRATCH_PORT"; }
  SCRATCH_UP=1
  ok "scratch cluster up on 127.0.0.1:$SCRATCH_PORT"
}

scratch_psql() {
  local db="$1"; shift
  if [ "${#SCRATCH_EXEC[@]}" -gt 0 ]; then
    "${SCRATCH_EXEC[@]}" psql -X -q -A -t -U nexus -h 127.0.0.1 -p "$SCRATCH_PORT" -d "$db" "$@"
  else
    psql -X -q -A -t -h 127.0.0.1 -p "$SCRATCH_PORT" -U nexus -d "$db" "$@"
  fi
}

scratch_restore() {
  if [ "${#SCRATCH_EXEC[@]}" -gt 0 ]; then
    "${SCRATCH_EXEC[@]}" pg_restore -U nexus -h 127.0.0.1 -p "$SCRATCH_PORT" -d "$2" \
      --exit-on-error --single-transaction < "$1"
  else
    pg_restore -h 127.0.0.1 -p "$SCRATCH_PORT" -U nexus -d "$2" \
      --exit-on-error --single-transaction "$1"
  fi
}

scratch_teardown() {
  [ "$SCRATCH_UP" -eq 1 ] || return 0
  [ -n "${SCRATCH_PGCTL:-}" ] && $SCRATCH_PGCTL -D "$SCRATCH_DATA" -m immediate stop >/dev/null 2>&1 || true
  SCRATCH_UP=0
  if [ "${#SCRATCH_EXEC[@]}" -gt 0 ]; then
    "${SCRATCH_EXEC[@]}" rm -rf "$SCRATCH_DATA" >/dev/null 2>&1 || true
  else
    rm -rf "$SCRATCH_DATA"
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

START_EPOCH="$(date +%s)"
START_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RUN_ID="nexus_drill_$(date -u +%Y%m%dT%H%M%SZ)"
SCRATCH_PREFIX="nexus_drill_$(date -u +%Y%m%dT%H%M%SZ | tr -d 'Z')"

step "restore drill ($MODE)"
log "artifact: $DIR"

CAPTURED="$(jq -r '.ended_at_utc // .started_at_utc // empty' "$MANIFEST")"
CAPTURED_EPOCH=""
if [ -n "$CAPTURED" ]; then
  CAPTURED_EPOCH="$(date -u -d "$CAPTURED" +%s 2>/dev/null || true)"
fi
if [ -z "$CAPTURED_EPOCH" ]; then
  warn "manifest has no usable timestamp; RPO will not be reported"
elif [ "$CAPTURED_EPOCH" -gt "$START_EPOCH" ]; then
  die "snapshot timestamp $CAPTURED is in the future; the manifest cannot be trusted"
fi

WORK="${TMPDIR:-/tmp}/nexus-drill-$$"
mkdir -p "$WORK"

# The artifact must carry the cluster globals, or this drill cannot prove the
# restore a real host performs. An artifact from before this step is refused
# rather than quietly drilled the old way.
GLOBALS_FILE="$(jq -r '.globals.file // empty' "$MANIFEST")"
[ -n "$GLOBALS_FILE" ] \
  || die "artifact has no globals.sql (manifest.globals): a database dump carries GRANTs but not the roles they name, so it cannot be proven to restore onto an empty server. Retake it with scripts/db/pg-backup.sh." 2
[ -f "$DIR/$GLOBALS_FILE" ] || die "manifest names $GLOBALS_FILE but it is not in $DIR" 2
GLOBALS_SHA="$(jq -r '.globals.sha256 // empty' "$MANIFEST")"
if [ -n "$GLOBALS_SHA" ]; then
  [ "$(sha256sum "$DIR/$GLOBALS_FILE" | awk '{print $1}')" = "$GLOBALS_SHA" ] \
    || die "globals.sql does not match the manifest sha256; the artifact is corrupt" 2
fi

scratch_provision
psql_globals() {
  if [ "${#SCRATCH_EXEC[@]}" -gt 0 ]; then
    "${SCRATCH_EXEC[@]}" psql -X -q -U nexus -h 127.0.0.1 -p "$SCRATCH_PORT" -d postgres -v ON_ERROR_STOP=0 -f - < "$DIR/$GLOBALS_FILE"
  else
    psql -X -q -h 127.0.0.1 -p "$SCRATCH_PORT" -U nexus -d postgres -v ON_ERROR_STOP=0 -f - < "$DIR/$GLOBALS_FILE"
  fi
}
psql_globals >"$WORK/globals.log" 2>&1 || true
if grep -qi 'ERROR' "$WORK/globals.log" && ! grep -qi 'already exists' "$WORK/globals.log"; then
  cat "$WORK/globals.log" >&2
  die "applying globals.sql to the scratch cluster failed"
fi
for role in $(sed -n 's/^CREATE ROLE \([A-Za-z0-9_]*\).*/\1/p' "$DIR/$GLOBALS_FILE"); do
  [ "$(scratch_psql postgres -c "select 1 from pg_roles where rolname='$role'")" = "1" ] \
    || die "role $role from globals.sql is missing after applying it"
done
ok "globals applied: $(sed -n 's/^CREATE ROLE \([A-Za-z0-9_]*\).*/\1/p' "$DIR/$GLOBALS_FILE" | tr '\n' ' ')"

SCRATCH_DBS=""
cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    if [ -n "$SCRATCH_DBS" ]; then log "keeping scratch databases for inspection:$SCRATCH_DBS"; fi
    log "keeping the scratch cluster at $SCRATCH_DATA (port $SCRATCH_PORT)"
  else
    scratch_teardown
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM
printf '[' > "$WORK/results.json"
FIRST=1
MISMATCH=0
TABLES_CHECKED=0
ROWS_CHECKED=0
DBS="$(jq -r '.databases[].name' "$MANIFEST")"
[ -n "$DBS" ] || die "manifest lists no databases"

for db in $DBS; do
  case "$db" in
    *[!A-Za-z0-9_.-]*) die "refusing unsafe database name in manifest: $db" ;;
  esac
  file="$(jq -r --arg n "$db" '.databases[] | select(.name==$n) | .dump_file' "$MANIFEST")"
  want_sha="$(jq -r --arg n "$db" '.databases[] | select(.name==$n) | .sha256' "$MANIFEST")"
  want_rows="$(jq -c --arg n "$db" '.databases[] | select(.name==$n) | .table_rows' "$MANIFEST")"
  dump="$DIR/$file"
  [ -s "$dump" ] || die "dump missing for $db: $file"

  got_sha="$(sha256sum "$dump" | awk '{print $1}')"
  [ "$got_sha" = "$want_sha" ] || { fail "$db: dump sha256 does not match the manifest (artifact is corrupt)"; MISMATCH=1; continue; }

  # Archive readability before we ask Postgres to restore it.
  if [ "$MODE" = "tcp" ]; then
    pg_restore --list "$dump" >/dev/null 2>&1 || { fail "$db: pg_restore cannot read the archive"; MISMATCH=1; continue; }
  else
    nexus_compose exec -T postgres \
      sh -c "pg_restore --list >/dev/null" < "$dump" 2>/dev/null \
      || { fail "$db: pg_restore cannot read the archive"; MISMATCH=1; continue; }
  fi

  scratch="${SCRATCH_PREFIX}_${db}"
  case "$scratch" in *[!A-Za-z0-9_]*) die "unsafe scratch database name: $scratch" ;; esac
  scratch_psql postgres -c "create database \"$scratch\"" >/dev/null || die "cannot create scratch database $scratch"
  SCRATCH_DBS="$SCRATCH_DBS $scratch"

  t0="$(date +%s)"
  if ! scratch_restore "$dump" "$scratch" 2>"$WORK/$db.err"; then
    fail "$db: restore into scratch database failed"
    sed -n '1,5p' "$WORK/$db.err" >&2
    rm -f "$WORK/$db.err"
    MISMATCH=1
    continue
  fi
  rm -f "$WORK/$db.err"
  restore_s=$(( $(date +%s) - t0 ))

  got_rows="$(scratch_psql "$scratch" -c "$(table_rows_sql)")"
  if [ -z "$got_rows" ]; then
    fail "$db: could not count rows in the restored copy"
    MISMATCH=1
    continue
  fi
  n_tables="$(printf '%s' "$got_rows" | jq 'length')"
  n_rows="$(printf '%s' "$got_rows" | jq '[.[].rows] | add // 0')"
  TABLES_CHECKED=$((TABLES_CHECKED + n_tables))
  ROWS_CHECKED=$((ROWS_CHECKED + n_rows))

  if [ "$(printf '%s' "$want_rows" | jq 'length')" -gt 0 ]; then
    if printf '%s' "$want_rows" | jq -S . > "$WORK/want.json" && \
       printf '%s' "$got_rows"  | jq -S . > "$WORK/got.json"; then
      if cmp -s "$WORK/want.json" "$WORK/got.json"; then
        verdict=match
        ok "$db: restored, $n_tables tables / $n_rows rows match the manifest (${restore_s}s)"
      else
        verdict=mismatch
        MISMATCH=1
        fail "$db: restored row counts do not match the manifest"
        jq -rn --slurpfile w "$WORK/want.json" --slurpfile g "$WORK/got.json" '
          ($w[0] | map({key:.table, value:.rows}) | from_entries) as $want
          | ($g[0] | map({key:.table, value:.rows}) | from_entries) as $got
          | (($want | keys) + ($got | keys) | unique)
          | map(select(($want[.] // null) != ($got[.] // null))
                | {table: ., manifest: ($want[.] // "absent"), restored: ($got[.] // "absent")})
          | .[:10][]
          | "        table \(.table): manifest=\(.manifest) restored=\(.restored)"' >&2 2>/dev/null || true
      fi
      rm -f "$WORK/want.json" "$WORK/got.json"
    else
      verdict=uncompared
      warn "$db: restored, but row counts could not be compared"
    fi
  else
    verdict=no_baseline
    warn "$db: restored, $n_tables tables / $n_rows rows, but the snapshot was taken without verification so there is nothing to compare against"
  fi

  [ "$FIRST" -eq 1 ] || printf ',' >> "$WORK/results.json"
  FIRST=0
  jq -nc --arg name "$db" --arg verdict "$verdict" --argjson tables "$n_tables" --argjson rows "$n_rows" --argjson secs "$restore_s" \
    '{database:$name,verdict:$verdict,tables:$tables,rows:$rows,restore_seconds:$secs}' >> "$WORK/results.json"
done
printf ']' >> "$WORK/results.json"

END_EPOCH="$(date +%s)"
END_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RTO=$((END_EPOCH - START_EPOCH))
RPO=""
if [ -n "$CAPTURED_EPOCH" ]; then RPO=$((START_EPOCH - CAPTURED_EPOCH)); fi

EVIDENCE_DIR="${NEXUS_LOG_DIR:-/var/log/nexus}"
mkdir -p "$EVIDENCE_DIR" 2>/dev/null || EVIDENCE_DIR="."
REPORT="${REPORT:-$EVIDENCE_DIR/pg-restore-drill-$RUN_ID.json}"

jq -n \
  --arg run "$RUN_ID" \
  --arg artifact "$DIR" \
  --arg mode "$MODE" \
  --arg verify "scratch-cluster" \
  --arg started "$START_ISO" \
  --arg ended "$END_ISO" \
  --arg host "$(hostname 2>/dev/null || echo unknown)" \
  --argjson rto "$RTO" \
  --argjson rpo "${RPO:-null}" \
  --argjson tables "$TABLES_CHECKED" \
  --argjson rows "$ROWS_CHECKED" \
  --argjson ok "$([ "$MISMATCH" -eq 0 ] && echo true || echo false)" \
  --slurpfile results "$WORK/results.json" \
  '{run_id:$run,artifact:$artifact,mode:$mode,verify_mode:$verify,host:$host,started_at_utc:$started,ended_at_utc:$ended,RPO_SECONDS:$rpo,RTO_SECONDS:$rto,tables_checked:$tables,rows_checked:$rows,ok:$ok,databases:$results[0]}' \
  > "$REPORT.tmp"
mv "$REPORT.tmp" "$REPORT"
rm -rf "$WORK"

step "drill result"
cat "$REPORT"
printf '\nreport: %s\n' "$REPORT" >&2

if [ "$MISMATCH" -ne 0 ]; then
  fail "restore drill FAILED — this snapshot is not a trustworthy rollback target"
  exit 1
fi
ok "restore drill passed: $TABLES_CHECKED tables, $ROWS_CHECKED rows, RTO ${RTO}s${RPO:+, RPO ${RPO}s}"
