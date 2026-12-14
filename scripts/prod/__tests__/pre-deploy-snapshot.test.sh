#!/usr/bin/env bash
# The pre-deploy snapshot step must tell three states apart, and only one of them
# lets a deploy continue:
#
#   no prior database on this host   first deploy: recorded, deploy continues
#   cluster present, unreachable     stop
#   state cannot be read             stop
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

# The harness runs the block in a subshell with these stubs. Each case sets the
# four variables the stubs read.
run_case() {  # <container-before> <exec-ok> <db-count> <backup-ok>
  local pre="$1" exec_ok="$2" count="$3" backup_ok="$4"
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
            *"count(*)"*) printf '%s\n' "$count" ;;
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
    SNAPSHOT_RECORD=""
    LAST_SNAPSHOT=""
    BACKUP_OK="$backup_ok" export BACKUP_OK
    # shellcheck disable=SC1090
    . "$BLOCK"
    printf 'RECORD=%s\n' "$SNAPSHOT_RECORD"
  )
}

# -- Case 1: a fresh host, nothing to snapshot ------------------------------
out="$(run_case none yes 0 1)"; rc=$?
if [ "$rc" -eq 0 ] && grep -q 'no prior database on this host, nothing to snapshot (first deploy)' <<< "$out" \
   && grep -q 'RECORD=skipped: no prior database on this host (first deploy)' <<< "$out"; then
  ok "first deploy on a fresh host continues, and says why"
else
  echo "FAIL case 1: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 2: the cluster was already here and cannot be reached -------------
out="$(run_case existed no 0 1)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'already on this host but psql cannot reach it' <<< "$out" \
   && grep -q 'STOPPED at pre-deploy database snapshot' <<< "$out"; then
  ok "a cluster that was already here and is unreachable still stops the deploy"
else
  echo "FAIL case 2: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 3: a new container that never accepts connections -----------------
out="$(run_case none no 0 1)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'did not accept connections within' <<< "$out"; then
  ok "a new container that never comes up stops rather than calling itself a first deploy"
else
  echo "FAIL case 3: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 4: databases exist and the dump fails -----------------------------
out="$(run_case existed yes 3 0)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'STOPPED at pre-deploy database snapshot' <<< "$out"; then
  ok "databases present and the dump fails: stop"
else
  echo "FAIL case 4: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 5: databases exist and the dump succeeds --------------------------
out="$(run_case existed yes 3 1)"; rc=$?
if [ "$rc" -eq 0 ] && grep -q 'snapshot verified' <<< "$out" \
   && grep -q 'RECORD=taken: /snapshots/pg-pre-deploy-20260101T000000Z' <<< "$out"; then
  ok "databases present and the dump succeeds: recorded as taken, with the artifact"
else
  echo "FAIL case 5: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 6: --skip-backup records the reason, not silence ------------------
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
  echo "FAIL case 6: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

# -- Case 7: a failure inside the step is recorded as a failure, not as "never
#    reached": a record that says the step did not run when it did is the same
#    untruth as a check passing on input it never saw.
out="$(run_case existed yes 3 0)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'RECORD=failed: pg-backup exited non-zero' <<< "$out"; then
  ok "a failure inside the snapshot step is recorded as failed, with its reason"
else
  echo "FAIL case 7: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

[ "$fails" -eq 0 ] || { echo "$fails case(s) failed" >&2; exit 1; }
echo "all cases passed"
