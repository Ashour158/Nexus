#!/usr/bin/env bash
# The pre-deploy snapshot step must only skip when there is provably nothing to
# lose, and must stop otherwise:
#
#   no completed-deploy record AND every service database empty   skip, and say why
#   anything else, dump fails                                     stop
#   anything else, dump succeeds                                  taken
#   state cannot be read                                          stop
#
# It runs the block from deploy.sh itself, extracted between the markers, so this
# exercises the shipped text rather than a copy of it. docker is stubbed: what is
# under test is the decision, not the container runtime.
#
#   bash scripts/prod/__tests__/pre-deploy-snapshot.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
DEPLOY="$REPO/scripts/prod/deploy.sh"
[ -f "$DEPLOY" ] || { echo "FAIL: no deploy.sh at $DEPLOY" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
BLOCK="$TMP/snapshot-block.sh"
sed -n '/^# >>> pre-deploy snapshot/,/^# <<< pre-deploy snapshot/p' "$DEPLOY" > "$BLOCK"
[ -s "$BLOCK" ] || { echo "FAIL: could not extract the snapshot block from deploy.sh" >&2; exit 1; }

fails=0
ok()   { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; }

# The harness runs the block in a subshell with these stubs. Each case sets what the
# stubs answer: whether a container existed, whether psql works, how many databases,
# how many live tuples, whether a completed-deploy record exists, and whether the
# dump succeeds.
run_case() {  # <container-before> <exec-ok> <db-count> <backup-ok> [rows] [marker]
  local pre="$1" exec_ok="$2" count="$3" backup_ok="$4" rows="${5:-0}" marker="${6:-none}"
  (
    set -uo pipefail
    step() { :; }
    warn() { printf 'warn %s\n' "$*" >&2; }
    ok()   { printf 'ok   %s\n' "$*"; }
    fail() { printf 'FAIL %s\n' "$*"; }
    on_failure() { printf 'STOPPED at %s\n' "$1"; printf 'RECORD=%s\n' "${SNAPSHOT_RECORD:-}"; exit 9; }
    sleep() { :; }
    nexus_compose() {
      case "$1" in
        ps)   [ "$pre" = "none" ] && return 0; printf '%s\n' "deadbeef"; return 0 ;;
        up)   return 0 ;;
        config) printf 'postgres\n'; return 0 ;;
        exec)
          [ "$exec_ok" = "yes" ] || return 1
          case "$*" in
            *"datname from pg_database"*) printf 'nexus_auth\nnexus_crm\nnexus_finance\n' | head -n "${count:-0}" ;;
            *"n_live_tup"*) [ "${rows}" = "unreadable" ] && return 1; printf '%s\n' "${rows}" ;;
            *) printf '1\n' ;;
          esac
          return 0 ;;
      esac
      return 0
    }
    REPO_ROOT="$TMP/repo"
    mkdir -p "$REPO_ROOT/scripts/db"
    cat > "$REPO_ROOT/scripts/db/pg-backup.sh" <<'BACKUP'
#!/usr/bin/env bash
[ "${BACKUP_OK:-1}" = "1" ] || { echo "  ERROR pg_dump failed" >&2; exit 1; }
echo "  artifact: /snapshots/pg-pre-deploy-20260101T000000Z"
BACKUP
    chmod +x "$REPO_ROOT/scripts/db/pg-backup.sh"
    SNAPSHOT_DIR="$TMP/snapshots"; mkdir -p "$SNAPSHOT_DIR"
    SKIP_BACKUP=0
    NEXUS_TARGET_BACKUP_MODE=container
    NEXUS_TARGET_DATASTORE_SERVICES="postgres"
    NEXUS_ENV_FILE="$TMP/prod.env"; : > "$NEXUS_ENV_FILE"
    STATE_FILE="$TMP/last-good"
    rm -f "$STATE_FILE"
    [ "$marker" = "present" ] && printf '{"tag":"previous"}\n' > "$STATE_FILE"
    SNAPSHOT_RECORD=""
    LAST_SNAPSHOT=""
    BACKUP_OK="$backup_ok" export BACKUP_OK
    # shellcheck disable=SC1090
    . "$BLOCK"
    printf 'RECORD=%s\n' "$SNAPSHOT_RECORD"
  )
}

# -- Case 1: nothing to lose, both signals agree ----------------------------
out="$(run_case none yes 3 1 0 none)"; rc=$?
if [ "$rc" -eq 0 ] \
   && grep -q 'nothing to snapshot: no completed deploy on this host and every service database is empty' <<< "$out" \
   && grep -q 'RECORD=skipped: nothing to snapshot: no completed deploy on this host and every service database is empty' <<< "$out"; then
  ok "no completed deploy and every database empty: skip, and say why in the same words"
else
  echo "FAIL case 1: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 2: the cluster was already here and cannot be reached -------------
out="$(run_case existed no 3 1 0 none)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'already on this host but psql cannot reach it' <<< "$out" \
   && grep -q 'STOPPED at pre-deploy database snapshot' <<< "$out"; then
  ok "a cluster that was already here and is unreachable still stops the deploy"
else
  echo "FAIL case 2: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 3: a new container that never accepts connections -----------------
out="$(run_case none no 3 1 0 none)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'did not accept connections within' <<< "$out"; then
  ok "a new container that never comes up stops rather than calling itself a first deploy"
else
  echo "FAIL case 3: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 4: a completed deploy is recorded, so there is something to lose --
out="$(run_case existed yes 3 0 0 present)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'STOPPED at pre-deploy database snapshot' <<< "$out"; then
  ok "a completed-deploy record alone is enough to refuse the skip, even with zero live tuples"
else
  echo "FAIL case 4: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 5: rows exist, so there is something to lose ----------------------
out="$(run_case existed yes 3 0 12 none)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'live tuples across 3 database(s) 36' <<< "$out"; then
  ok "live tuples alone are enough to refuse the skip, even with no completed-deploy record"
else
  echo "FAIL case 5: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 6: a count that cannot be read is not a zero ----------------------
out="$(run_case existed yes 3 0 unreadable none)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'a count could not be read' <<< "$out"; then
  ok "an unreadable row count stops rather than reading as empty"
else
  echo "FAIL case 6: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 7: the dump succeeds and the snapshot is recorded as taken --------
out="$(run_case existed yes 3 1 12 none)"; rc=$?
if [ "$rc" -eq 0 ] && grep -q 'snapshot verified' <<< "$out" \
   && grep -q 'RECORD=taken: /snapshots/pg-pre-deploy-20260101T000000Z' <<< "$out"; then
  ok "with data present and the dump succeeding, the snapshot is recorded as taken"
else
  echo "FAIL case 7: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 8: a failure inside the step is recorded as failed ----------------
out="$(run_case existed yes 3 0 12 none)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'RECORD=failed: pg-backup exited non-zero' <<< "$out"; then
  ok "a failure inside the snapshot step is recorded as failed, with its reason"
else
  echo "FAIL case 8: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 9: --skip-backup records the reason, not silence ------------------
out="$(
  ( set -uo pipefail
    step() { :; }; warn() { :; }; ok() { :; }; fail() { printf 'FAIL %s\n' "$*"; }; on_failure() { exit 9; }
    SNAPSHOT_RECORD=""; SKIP_BACKUP=1; LAST_SNAPSHOT=""
    . "$BLOCK"
    printf 'RECORD=%s\n' "$SNAPSHOT_RECORD" )
)"; rc=$?
if [ "$rc" -eq 0 ] && grep -q 'RECORD=skipped: --skip-backup' <<< "$out"; then
  ok "--skip-backup is recorded with its reason"
else
  echo "FAIL case 9: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

[ "$fails" -eq 0 ] || { echo "$fails case(s) failed" >&2; exit 1; }
echo "all cases passed"
