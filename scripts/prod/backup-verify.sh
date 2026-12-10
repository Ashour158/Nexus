#!/usr/bin/env bash
# Restore verification for both backup kinds. Run weekly by nexus-backup-verify.timer.
#
#   1. the newest nightly encrypted artifact (Postgres + ClickHouse + Meilisearch
#      + MinIO) through scripts/nexus-restore-drill.sh
#   2. the newest pre-deploy Postgres snapshot through scripts/db/pg-restore-drill.sh
#
# Both must pass. A missing dependency is a failure, not a skip: a drill that
# silently did not run reads exactly like a drill that passed.
#
#   scripts/prod/backup-verify.sh                 # newest of both
#   scripts/prod/backup-verify.sh --nightly-only
#   scripts/prod/backup-verify.sh --snapshot-only
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

BACKUP_DIR="${BACKUP_LOCAL_DIR:-/var/backups/nexus}"
SNAPSHOT_DIR="${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}"
NIGHTLY=1
SNAPSHOT=1

while [ "$#" -gt 0 ]; do
  case "$1" in
    --nightly-only) SNAPSHOT=0; shift ;;
    --snapshot-only) NIGHTLY=0; shift ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

if [ -f "$NEXUS_ENV_FILE" ]; then
  # shellcheck disable=SC1090
  set -a; . "$NEXUS_ENV_FILE"; set +a
  BACKUP_DIR="${BACKUP_LOCAL_DIR:-$BACKUP_DIR}"
  SNAPSHOT_DIR="${PG_SNAPSHOT_DIR:-$SNAPSHOT_DIR}"
fi

nexus_cd_repo
REPO_ROOT="$(pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
REPORT_DIR="${RESTORE_DRILL_REPORT_DIR:-/var/log/nexus}"
mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/backup-verify-$STAMP.json"

FAILED=""
NIGHTLY_ARTIFACT=""
SNAPSHOT_DIR_USED=""

if [ "$NIGHTLY" -eq 1 ]; then
  step "nightly artifact restore drill"
  NIGHTLY_ARTIFACT="$(ls -1t "$BACKUP_DIR"/nexus-backup-*.tar.age 2>/dev/null | head -n1 || true)"
  if [ -z "$NIGHTLY_ARTIFACT" ]; then
    fail "no nightly artifact in $BACKUP_DIR"
    FAILED="$FAILED nightly:missing"
  else
    missing=""
    for c in age tar jq sha256sum docker curl find awk sed sort cmp base64 flock mc; do
      command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
    done
    if [ -n "$missing" ]; then
      fail "cannot run the nightly drill, missing:$missing"
      FAILED="$FAILED nightly:deps"
    elif ! ENV_FILE="$NEXUS_ENV_FILE" bash "$REPO_ROOT/scripts/nexus-restore-drill.sh" "$NIGHTLY_ARTIFACT"; then
      fail "nightly restore drill FAILED for $NIGHTLY_ARTIFACT"
      FAILED="$FAILED nightly:drill"
    else
      ok "nightly artifact restores and matches its manifest"
    fi
  fi
fi

if [ "$SNAPSHOT" -eq 1 ]; then
  step "pre-deploy snapshot restore drill"
  SNAPSHOT_DIR_USED="$(ls -1dt "$SNAPSHOT_DIR"/pg-* 2>/dev/null | head -n1 || true)"
  if [ -z "$SNAPSHOT_DIR_USED" ]; then
    warn "no pre-deploy snapshot to drill (none taken since this host was built)"
  elif ! bash "$REPO_ROOT/scripts/db/pg-restore-drill.sh" --dir "$SNAPSHOT_DIR_USED" --env-file "$NEXUS_ENV_FILE"; then
    fail "snapshot restore drill FAILED for $SNAPSHOT_DIR_USED"
    FAILED="$FAILED snapshot:drill"
  else
    ok "snapshot restores and matches its manifest"
  fi
fi

jq -n \
  --arg ts "$STAMP" \
  --arg host "$(hostname 2>/dev/null || echo unknown)" \
  --arg nightly "$NIGHTLY_ARTIFACT" \
  --arg snapshot "$SNAPSHOT_DIR_USED" \
  --arg failed "$(printf '%s' "$FAILED" | sed 's/^ //')" \
  --argjson ok "$([ -z "$FAILED" ] && echo true || echo false)" \
  '{run_id:("backup-verify-" + $ts),host:$host,ok:$ok,failed:$failed,nightly_artifact:$nightly,snapshot:$snapshot}' \
  > "$REPORT"
log "report: $REPORT"

if [ -n "$FAILED" ]; then
  fail "backup verification FAILED:$FAILED"
  exit 1
fi
ok "backup verification passed"
