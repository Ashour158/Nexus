#!/usr/bin/env bash
# What this proves, and why it exists:
#
# On the seventh deploy drill (run 49422290347, 2026-12-14) the deploy failed in
# the tenant smoke test and then died inside its own failure handler:
#
#   scripts/prod/deploy.sh: line 204: LAST_SNAPSHOT: unbound variable
#
# LAST_SNAPSHOT is assigned only when the snapshot step takes a snapshot. A first
# deploy that finds nothing to snapshot (no completed release, every service
# database empty) leaves it unset, and the recovery advice reads it. Under
# `set -u` that killed the handler before write_evidence ran, so the run produced
# no evidence record at all - the record the deploy path is audited from - and
# the recovery advice stopped at option 3, at the moment an operator needs it.
#
# So this harness drives the real failure path, not a copy of it: fail_step from
# scripts/prod/fail-step.sh, then the three functions extracted from deploy.sh
# between their markers, under the same `set -u` the deploy runs with. It asserts
# the record is written and that the advice is true for the state the deploy is
# actually in.
#
#   bash scripts/prod/__tests__/deploy-failure-path.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
DEPLOY="$REPO/scripts/prod/deploy.sh"
FAIL_STEP="$REPO/scripts/prod/fail-step.sh"
[ -f "$DEPLOY" ] || { echo "FAIL: missing $DEPLOY" >&2; exit 1; }
[ -f "$FAIL_STEP" ] || { echo "FAIL: missing $FAIL_STEP" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BLOCK="$TMP/failure-path.sh"
sed -n '/^# >>> failure path/,/^# <<< failure path/p' "$DEPLOY" > "$BLOCK"
[ -s "$BLOCK" ] || { echo "FAIL: could not extract the failure path from deploy.sh" >&2; exit 1; }
for fn in rollback_to_known_good on_failure write_evidence; do
  grep -q "^${fn}()" "$BLOCK" || { echo "FAIL: the extracted block has no ${fn}" >&2; exit 1; }
done

# The deploy's own default for LAST_SNAPSHOT, read out of the script instead of
# restated here. If it is removed, this test must red rather than paper over it -
# and it has to sit above the failure path, or a failure before the snapshot step
# can still reach the unset variable.
DEFAULT_LINE="$(grep -n '^LAST_SNAPSHOT=' "$DEPLOY" | head -1 | cut -d: -f1)"
MARKER_LINE="$(grep -n '^# >>> failure path' "$DEPLOY" | head -1 | cut -d: -f1)"
[ -n "$DEFAULT_LINE" ] || { echo "FAIL: deploy.sh declares no LAST_SNAPSHOT default, so the first-deploy failure path reads an unset variable" >&2; exit 1; }
[ -n "$MARKER_LINE" ] || { echo "FAIL: no failure-path marker in deploy.sh" >&2; exit 1; }
[ "$DEFAULT_LINE" -lt "$MARKER_LINE" ] || { echo "FAIL: LAST_SNAPSHOT is defaulted at line $DEFAULT_LINE, below the failure path at $MARKER_LINE, so a failure before the snapshot step still dies" >&2; exit 1; }
LAST_SNAPSHOT_DEFAULT="$(sed -n "${DEFAULT_LINE}p" "$DEPLOY")"

fails=0
ok()   { printf 'ok   %s\n' "$*"; }
bad_t() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# run_failure <snapshot-record> <state-file: present|absent> <auto-rollback: 0|1>
# Drives fail_step "tenant smoke test" against a command that fails, exactly as
# deploy.sh does when the smoke test exits non-zero.
run_failure() {
  local record="$1" state="$2" rollback="$3" case_dir
  case_dir="$(mktemp -d "$TMP/case.XXXXXX")"
  mkdir -p "$case_dir/evidence"
  [ "$state" = present ] && printf 'tag=previous\n' > "$case_dir/last-good"
  OUT="$(
    set -uo pipefail
    exec 2>&1
    # The deploy's own vocabulary, reduced to what this path uses.
    step() { printf '== %s\n' "$*"; }
    fail() { printf ' FAIL %s\n' "$*"; }
    ok()   { printf '   ok %s\n' "$*"; }
    warn() { printf ' warn %s\n' "$*"; }
    die()  { printf 'ERROR: %s\n' "$*"; exit 1; }
    # write_evidence lists the compose images; the deploy reads them from the
    # compose file set, and a failure-path test has no stack to ask.
    nexus_compose() { printf 'ghcr.io/example/nexus-web:test\n'; }

    DEPLOY_ID="deploy-20261214T230159Z"
    TAG="d4b6c49ece73548d081e3e4132693823ca866711"
    GIT_SHA="$TAG"
    GIT_BRANCH=main
    IMAGES=registry
    NEXUS_ENV_FILE="$case_dir/prod.env"
    DEPLOY_STARTED="2026-12-14T23:01:59Z"
    EVIDENCE_DIR="$case_dir/evidence"
    STATE_FILE="$case_dir/last-good"
    SNAPSHOT_DIR="$case_dir/snapshots"
    SNAPSHOT_RECORD="$record"
    SKIP_BACKUP=0
    SKIP_MIGRATIONS=0
    AUTO_ROLLBACK="$rollback"
    NEXUS_TARGET_COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.prod.yml)
    NEXUS_TARGET_COMPOSE_FILES_STR="${NEXUS_TARGET_COMPOSE_FILES[*]} -f docker-compose.crm-scale.yml"
    # LAST_SNAPSHOT arrives only from the deploy's own default, evaluated here
    # exactly as the script would have done it before reaching this code. Nothing
    # else assigns it on the path where the snapshot step found nothing, which is
    # the state that killed the seventh drill.
    eval "$LAST_SNAPSHOT_DEFAULT"
    # The snapshot step assigns LAST_SNAPSHOT only when it takes one
    # (deploy.sh: "taken: <path>" -> LAST_SNAPSHOT). Mirror exactly that, so the
    # case that killed the drill - skipped, so unset - stays unset here.
    case "$SNAPSHOT_RECORD" in
      taken:*) LAST_SNAPSHOT="${SNAPSHOT_RECORD#taken: }" ;;
    esac
    . "$FAIL_STEP"
    . "$BLOCK"
    fail_step "tenant smoke test" false
  )"
  RC=$?
  CASE_DIR="$case_dir"
}

# ── 1. first deploy, nothing to snapshot, then a failure ────────────────────
run_failure "skipped: nothing to snapshot: no completed deploy on this host and every service database is empty" absent 1
if grep -q 'unbound variable' <<< "$OUT"; then
  bad_t "the failure path died on an unbound variable: $(grep -o '[A-Z_]*: unbound variable' <<< "$OUT" | head -1)"
  printf '%s\n' "$OUT" | sed 's/^/     /'
else
  ok "the first-deploy failure path runs to the end without an unbound variable"
fi
if grep -Fq 'docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.crm-scale.yml --env-file' <<< "$OUT"; then
  ok "recovery advice includes the active CRM overlay"
else
  bad_t "recovery advice lost the active CRM overlay"
fi
if [ "$RC" -ne 0 ]; then
  ok "the deploy still reports failure (exit ${RC})"
else
  bad_t "the path exited 0, so a failed deploy would read as a success"
fi

# ── 2. the evidence record exists, and describes this failure ───────────────
RECORD="$CASE_DIR/evidence/deploy-20261214T230159Z.json"
if [ -f "$RECORD" ]; then
  ok "the evidence record was written: $(basename "$RECORD")"
  if jq -e '.status == "failed"' "$RECORD" >/dev/null 2>&1; then
    ok "the record says status=failed"
  else
    bad_t "the record does not say status=failed: $(jq -c '.status' "$RECORD" 2>&1)"
  fi
  if jq -e '.failed_stage == "tenant smoke test"' "$RECORD" >/dev/null 2>&1; then
    ok "the record names the stage that failed"
  else
    bad_t "the record does not name the stage: $(jq -c '.failed_stage' "$RECORD" 2>&1)"
  fi
  if jq -e '.pre_deploy_snapshot.status == "skipped"' "$RECORD" >/dev/null 2>&1; then
    ok "the record carries the snapshot outcome the deploy actually had (skipped)"
  else
    bad_t "the record's snapshot outcome is wrong: $(jq -c '.pre_deploy_snapshot' "$RECORD" 2>&1)"
  fi
else
  bad_t "no evidence record at $RECORD; the failure left nothing behind to audit"
  printf '%s\n' "$OUT" | sed 's/^/     /'
fi

# ── 3. the advice is true for the state: no snapshot means say so ───────────
if grep -q 'there is no pre-deploy snapshot to restore' <<< "$OUT"; then
  ok "with nothing snapshotted, the advice says there is no snapshot to restore"
else
  bad_t "with nothing snapshotted, the advice does not say so"
  printf '%s\n' "$OUT" | sed 's/^/     /'
fi
if grep -q 'pg-restore-drill.sh --dir  ' <<< "$OUT" || grep -qE 'pg-restore-drill\.sh --dir $' <<< "$OUT"; then
  bad_t "the advice printed a restore command with an empty --dir"
fi

# ── 4. with a snapshot, the advice names it ─────────────────────────────────
run_failure "taken: /var/backups/nexus/snapshots/pg-pre-deploy-1" absent 1
if grep -q 'pg-restore-drill.sh --dir /var/backups/nexus/snapshots/pg-pre-deploy-1' <<< "$OUT"; then
  ok "with a snapshot, the advice names the directory to restore from"
else
  bad_t "with a snapshot taken, the advice did not name it"
  printf '%s\n' "$OUT" | sed 's/^/     /'
fi
if jq -e '.pre_deploy_snapshot.status == "taken"' "$CASE_DIR/evidence/deploy-20261214T230159Z.json" >/dev/null 2>&1; then
  ok "the record says the snapshot was taken, and carries its path"
else
  bad_t "the record's snapshot outcome is wrong when a snapshot exists: $(jq -c '.pre_deploy_snapshot' "$CASE_DIR/evidence/deploy-20261214T230159Z.json" 2>&1)"
fi

# ── 5. a known-good release with --no-rollback: says so, still records ─────
# The other side of the same function. It must not reach the first-deploy advice
# at all, and the failure must still be recorded after the rollback declines.
run_failure "taken: /snaps/pg-pre-deploy-1" present 0
if grep -q 'not rolling back automatically' <<< "$OUT"; then
  ok "with a known-good release and --no-rollback, it says it is not rolling back"
else
  bad_t "the rollback branch did not report --no-rollback: $(printf '%s' "$OUT" | head -3 | tr '\n' ' ')"
fi
if grep -q 'there is no pre-deploy snapshot to restore' <<< "$OUT"; then
  bad_t "the rollback branch reached the first-deploy advice, which it must not"
fi
if [ -f "$CASE_DIR/evidence/deploy-20261214T230159Z.json" ]; then
  ok "the failure is still recorded after the rollback declines"
else
  bad_t "no evidence record when the rollback declined; the failure would vanish"
fi

if [ "$fails" -gt 0 ]; then
  printf '\n%d case(s) failed\n' "$fails" >&2
  exit 1
fi
printf '\nall cases passed\n'
