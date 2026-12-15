#!/usr/bin/env bash
# What this proves, and why it exists:
#
# The twelfth deploy drill came back green and its own record disagreed with itself.
# The evidence JSON said pre_deploy_snapshot.status = "skipped" with the reason
# ("nothing to snapshot: no completed deploy on this host and every service database
# is empty"), while the release line an operator reads said
#
#   Recorded known-good deploy ... (migrations applied, snapshot taken)
#
# scripts/rollback.sh:70 defaulted snapshot to "taken" and only flipped it when
# SKIP_BACKUP=1, and the first-deploy path skips the snapshot with SKIP_BACKUP=0.
# The rollback record is what someone trusts at three in the morning, and "snapshot
# taken" and "no snapshot" are the difference between a rollback that can restore
# data and one that cannot.
#
# So the outcome is now parsed once, from the record the snapshot step itself wrote,
# and both readers take it from there. This asserts they agree: the same input
# produces the same answer in the evidence JSON, in the state file and in the line.
#
#   bash scripts/prod/__tests__/deploy-record-snapshot.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
DEPLOY="$REPO/scripts/prod/deploy.sh"
ROLLBACK="$REPO/scripts/rollback.sh"
[ -f "$DEPLOY" ] || { echo "FAIL: missing $DEPLOY" >&2; exit 1; }
[ -f "$ROLLBACK" ] || { echo "FAIL: missing $ROLLBACK" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BLOCK="$TMP/failure-path.sh"
sed -n '/^# >>> failure path/,/^# <<< failure path/p' "$DEPLOY" > "$BLOCK"
for fn in snapshot_outcome write_evidence; do
  grep -q "^${fn}()" "$BLOCK" || { echo "FAIL: the extracted block has no ${fn}" >&2; exit 1; }
done

fails=0
ok()   { printf 'ok   %s\n' "$*"; }
bad_t() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# record_for <snapshot-record> -> sets REC_LINE, REC_STATE, EV_STATUS, EV_REASON
record_for() {
  local record="$1" dir
  dir="$(mktemp -d "$TMP/case.XXXXXX")"
  mkdir -p "$dir/evidence"
  OUT="$(
    set -uo pipefail
    exec 2>&1
    step() { printf '== %s\n' "$*"; }
    fail() { printf ' FAIL %s\n' "$*"; }
    ok()   { printf '   ok %s\n' "$*"; }
    warn() { printf ' warn %s\n' "$*"; }
    nexus_compose() { printf 'ghcr.io/example/nexus-web:test\n'; }
    DEPLOY_ID="deploy-test"
    TAG="b3099629"; GIT_SHA="b3099629"; GIT_BRANCH=main; IMAGES=registry
    NEXUS_ENV_FILE="$dir/prod.env"; DEPLOY_STARTED="2026-12-15T03:54:02Z"
    EVIDENCE_DIR="$dir/evidence"; STATE_FILE="$dir/last-good"; SNAPSHOT_DIR="$dir/snaps"
    SNAPSHOT_RECORD="$record"; SKIP_BACKUP=0; SKIP_MIGRATIONS=0
    . "$BLOCK"
    snapshot_outcome
    write_evidence "success" ""
    # the record step, exactly as deploy.sh calls it
    IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA" BUILT_AT="$DEPLOY_STARTED" \
      SKIP_MIGRATIONS="$SKIP_MIGRATIONS" SKIP_BACKUP="$SKIP_BACKUP" \
      SNAPSHOT_STATUS="$SNAPSHOT_STATUS" SNAPSHOT_REASON="$SNAPSHOT_REASON" \
      NEXUS_DIR="$REPO" NEXUS_STATE_FILE="$STATE_FILE" \
      NEXUS_RELEASES_FILE="$dir/releases.log" NEXUS_ENV_FILE="$NEXUS_ENV_FILE" \
      GHCR_OWNER=ashour158 \
      bash "$ROLLBACK" record
  )"
  REC_LINE="$(printf '%s\n' "$OUT" | grep 'Recorded known-good deploy' | tail -1)"
  REC_STATE="$(sed -n 's/^SNAPSHOT=//p' "$dir/last-good" 2>/dev/null)"
  EV_STATUS="$(jq -r '.pre_deploy_snapshot.status' "$dir/evidence/deploy-test.json" 2>/dev/null)"
  EV_REASON="$(jq -r '.pre_deploy_snapshot.reason' "$dir/evidence/deploy-test.json" 2>/dev/null)"
}

# ── 1. first deploy: nothing to snapshot ────────────────────────────────────
FIRST_REASON="nothing to snapshot: no completed deploy on this host and every service database is empty"
record_for "skipped: $FIRST_REASON"
if [ "$EV_STATUS" = "skipped" ]; then
  ok "the evidence record says the snapshot was skipped"
else
  bad_t "the evidence record says '$EV_STATUS', expected skipped"
fi
if [ "$REC_STATE" = "skipped" ]; then
  ok "the state file records SNAPSHOT=skipped, the same outcome as the evidence"
else
  bad_t "the state file records SNAPSHOT='$REC_STATE' while the evidence says '$EV_STATUS'"
fi
if grep -q 'no snapshot: ' <<< "$REC_LINE"; then
  ok "the release line says there is no snapshot, in words"
else
  bad_t "the release line does not say there is no snapshot: $REC_LINE"
fi
if grep -q 'snapshot taken' <<< "$REC_LINE"; then
  bad_t "the release line claims a snapshot was taken when none was: $REC_LINE"
fi
if grep -qF "$FIRST_REASON" <<< "$REC_LINE"; then
  ok "the release line carries the reason the deploy recorded, not a second guess"
else
  bad_t "the release line does not carry the recorded reason: $REC_LINE"
fi

# ── 2. a snapshot that was taken ────────────────────────────────────────────
record_for "taken: /var/backups/nexus/snapshots/pg-pre-deploy-1"
if [ "$EV_STATUS" = "taken" ] && [ "$REC_STATE" = "taken" ]; then
  ok "with a snapshot, the evidence and the state file both say taken"
else
  bad_t "with a snapshot, evidence='$EV_STATUS' state='$REC_STATE'"
fi
if grep -q 'snapshot taken' <<< "$REC_LINE"; then
  ok "the release line says snapshot taken"
else
  bad_t "the release line does not say snapshot taken: $REC_LINE"
fi

# ── 3. a caller that passes no outcome is told, not guessed ─────────────────
# The fallback matters because scripts/rollback.sh record is runnable on its own.
# It must not default to "taken": an unknown outcome is what it is.
dir="$(mktemp -d "$TMP/raw.XXXXXX")"
raw_line="$(
  IMAGE_TAG=abc123 GIT_SHA=abc123 BUILT_AT=now \
  NEXUS_DIR="$REPO" NEXUS_STATE_FILE="$dir/last-good" NEXUS_RELEASES_FILE="$dir/releases.log" \
  NEXUS_ENV_FILE="$dir/none" GHCR_OWNER=ashour158 \
  bash "$ROLLBACK" record 2>&1 | grep 'Recorded known-good deploy' | tail -1
)"
if grep -q 'no snapshot: the caller passed no snapshot outcome' <<< "$raw_line"; then
  ok "with no outcome passed, the release line says so instead of claiming a snapshot"
else
  bad_t "with no outcome passed, the release line reads: $raw_line"
fi

if [ "$fails" -gt 0 ]; then
  printf '\n%d case(s) failed\n' "$fails" >&2
  exit 1
fi
printf '\nall cases passed\n'
