#!/usr/bin/env bash
# Backup freshness check — makes "the backup silently stopped" visible.
#
# A nightly timer that stopped firing produces no error anywhere; the first
# evidence is usually the day you need the backup. This checks the age of the
# newest artifacts and of the newest restore drill, and raises an Alertmanager
# alert when anything is stale.
#
#   scripts/check-backup-freshness.sh --preflight   # validate configuration only
#   scripts/check-backup-freshness.sh               # check and alert
#   scripts/check-backup-freshness.sh --quiet       # exit code only, no output on success
#
# Exit codes: 0 fresh, 1 stale or misconfigured.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/prod/lib.sh"

BACKUP_DIR="${BACKUP_LOCAL_DIR:-/var/backups/nexus}"
SNAPSHOT_DIR="${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}"
REPORT_DIR="${RESTORE_DRILL_REPORT_DIR:-/var/log/nexus}"
NIGHTLY_MAX_H="${NIGHTLY_MAX_AGE_HOURS:-26}"
SNAPSHOT_MAX_H="${SNAPSHOT_MAX_AGE_HOURS:-72}"
DRILL_MAX_D="${DRILL_MAX_AGE_DAYS:-8}"
ALERTMANAGER="${ALERTMANAGER_URL:-http://127.0.0.1:9093}"
WEBHOOK="${ALERT_WEBHOOK_URL:-}"
PREFLIGHT=0
QUIET=0
STALE=0
PROBLEMS=""

usage() { sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --preflight) PREFLIGHT=1; shift ;;
    --quiet) QUIET=1; shift ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

# Load the runtime dotenv when it exists so BACKUP_LOCAL_DIR etc. are honoured
# by the systemd unit, which only sets ENV_FILE.
if [ -f "${ENV_FILE:-$NEXUS_ENV_FILE}" ]; then
  # shellcheck disable=SC1090
  set -a; . "${ENV_FILE:-$NEXUS_ENV_FILE}"; set +a
  BACKUP_DIR="${BACKUP_LOCAL_DIR:-$BACKUP_DIR}"
  SNAPSHOT_DIR="${PG_SNAPSHOT_DIR:-$SNAPSHOT_DIR}"
  REPORT_DIR="${RESTORE_DRILL_REPORT_DIR:-$REPORT_DIR}"
  ALERTMANAGER="${ALERTMANAGER_URL:-$ALERTMANAGER}"
  WEBHOOK="${ALERT_WEBHOOK_URL:-$WEBHOOK}"
fi

newest_age_hours() {
  # $1 = directory, remaining args = find predicates. Prints integer hours,
  # or nothing when there is no match. No eval: paths come from the environment.
  local dir="$1"; shift
  local found ts
  found="$(find "$dir" "$@" -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -n1)"
  [ -n "$found" ] || return 0
  ts="${found%% *}"
  printf '%s\n' $(( ( $(date +%s) - ts ) / 3600 ))
}

post_alert() {
  # $1 = alertname, $2 = severity, $3 = summary, $4 = description
  local name="$1" sev="$2" summary="$3" desc="$4"
  local payload
  payload="$(jq -nc \
    --arg name "$name" --arg sev "$sev" --arg sum "$summary" --arg desc "$desc" \
    --arg host "$(hostname 2>/dev/null || echo unknown)" \
    '[{labels:{alertname:$name,severity:$sev,service:"backup",instance:$host},
       annotations:{summary:$sum,description:$desc},
       generatorURL:"nexus://scripts/check-backup-freshness.sh"}]')"

  if [ -n "$ALERTMANAGER" ] && curl -sf -X POST -H 'Content-Type: application/json' \
       -d "$payload" "$ALERTMANAGER/api/v2/alerts" >/dev/null 2>&1; then
    log "alert '$name' delivered to Alertmanager ($ALERTMANAGER)"
    return 0
  fi
  if [ -n "$WEBHOOK" ] && curl -sf -X POST -H 'Content-Type: application/json' \
       -d "$(jq -nc --arg t "NEXUS $name: $summary — $desc" '{text:$t}')" "$WEBHOOK" >/dev/null 2>&1; then
    log "alert '$name' delivered to webhook"
    return 0
  fi
  fail "alert '$name' could not be delivered (Alertmanager: ${ALERTMANAGER:-unset}, webhook: ${WEBHOOK:+set})"
  return 1
}

if [ "$PREFLIGHT" -eq 1 ]; then
  step "backup freshness preflight"
  printf '  backup dir:   %s\n' "$BACKUP_DIR"
  printf '  snapshot dir: %s\n' "$SNAPSHOT_DIR"
  printf '  report dir:   %s\n' "$REPORT_DIR"
  printf '  alertmanager: %s\n' "${ALERTMANAGER:-<unset>}"
  printf '  webhook:      %s\n' "${WEBHOOK:+<set>}${WEBHOOK:-<unset>}"
  [ -d "$BACKUP_DIR" ] || warn "backup dir does not exist yet: $BACKUP_DIR"
  [ -n "$ALERTMANAGER$WEBHOOK" ] || die "no alert destination configured (ALERTMANAGER_URL or ALERT_WEBHOOK_URL)"
  ok "configuration looks usable"
  exit 0
fi

step "backup freshness"

nightly_h="$(newest_age_hours "$BACKUP_DIR" -maxdepth 1 -name 'nexus-backup-*.tar.age' -type f)"
if [ -z "$nightly_h" ]; then
  PROBLEMS="$PROBLEMS nightly:none"
  STALE=1
  fail "no nightly encrypted backup found in $BACKUP_DIR"
  post_alert "NexusBackupMissing" critical \
    "No nightly backup artifact exists" \
    "No nexus-backup-*.tar.age in $BACKUP_DIR on $(hostname 2>/dev/null || echo this host)." || true
elif [ "$nightly_h" -gt "$NIGHTLY_MAX_H" ]; then
  PROBLEMS="$PROBLEMS nightly:${nightly_h}h"
  STALE=1
  fail "newest nightly backup is ${nightly_h}h old (limit ${NIGHTLY_MAX_H}h)"
  post_alert "NexusBackupStale" critical \
    "Nightly backup is ${nightly_h}h old" \
    "Newest nexus-backup-*.tar.age in $BACKUP_DIR is ${nightly_h} hours old; the nightly timer is not producing artifacts." || true
else
  ok "newest nightly backup is ${nightly_h}h old"
fi

snapshot_h="$(newest_age_hours "$SNAPSHOT_DIR" -maxdepth 2 -name 'manifest.json' -type f)"
if [ -z "$snapshot_h" ]; then
  warn "no pre-deploy database snapshot found in $SNAPSHOT_DIR (expected only after a deploy)"
elif [ "$snapshot_h" -gt "$SNAPSHOT_MAX_H" ]; then
  warn "newest pre-deploy snapshot is ${snapshot_h}h old; the next deploy will take a fresh one"
else
  ok "newest pre-deploy snapshot is ${snapshot_h}h old"
fi

drill_d=""
newest_drill="$(find "$REPORT_DIR" -maxdepth 1 \( -name 'pg-restore-drill-*.json' -o -name 'nexus_drill_*.json' \) -type f -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -n1)"
if [ -z "$newest_drill" ]; then
  PROBLEMS="$PROBLEMS drill:none"
  STALE=1
  fail "no restore drill report in $REPORT_DIR; a backup that has never been restored is unproven"
  post_alert "NexusRestoreDrillMissing" warning \
    "No restore drill has been recorded" \
    "No restore drill report in $REPORT_DIR. Run scripts/db/pg-restore-drill.sh and scripts/nexus-restore-drill.sh." || true
else
  drill_d=$(( ( $(date +%s) - ${newest_drill%% *} ) / 86400 ))
  if [ "$drill_d" -gt "$DRILL_MAX_D" ]; then
    STALE=1
    fail "newest restore drill is ${drill_d}d old (limit ${DRILL_MAX_D}d)"
    post_alert "NexusRestoreDrillStale" warning \
      "Restore drill is ${drill_d} days old" \
      "The newest restore drill report is ${drill_d} days old; backups are not being proven restorable." || true
  else
    ok "newest restore drill is ${drill_d}d old"
  fi
  # A drill that ran and failed is worse than none: it was recorded as evidence.
  if [ "$(jq -r '.ok // true' "${newest_drill#* }" 2>/dev/null)" = "false" ]; then
    STALE=1
    fail "the newest restore drill FAILED: ${newest_drill#* }"
    post_alert "NexusRestoreDrillFailed" critical \
      "The last restore drill failed" \
      "Restore drill report ${newest_drill#* } recorded ok=false." || true
  fi
fi

if [ "$STALE" -ne 0 ]; then
  step "backup freshness FAILED"
  printf '  problems:%s\n' "$PROBLEMS" >&2
  exit 1
fi

[ "$QUIET" -eq 1 ] || step "backup freshness OK"
exit 0
