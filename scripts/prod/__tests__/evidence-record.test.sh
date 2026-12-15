#!/usr/bin/env bash
# write_evidence must not report success when it did not write the record.
#
#   bash evidence-record.test.sh                 # the deploy.sh in this worktree
#   bash evidence-record.test.sh --deploy PATH   # another deploy.sh, e.g. the pre-image
#
# It extracts the real function out of deploy.sh rather than copying it, so the
# test tracks the file it is about. Three cases; the pre-image passes only the
# first, and returns 0 in the two where it wrote nothing.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
DEPLOY="$REPO/scripts/prod/deploy.sh"
while [ $# -gt 0 ]; do case "$1" in --deploy) DEPLOY="$2"; shift 2 ;; *) echo "unknown arg $1" >&2; exit 2 ;; esac; done
[ -f "$DEPLOY" ] || { echo "FAIL: no deploy.sh at $DEPLOY" >&2; exit 1; }

# write_evidence reads the snapshot outcome through snapshot_outcome(), which is
# defined beside it and is part of the same unit: extracting one without the other
# leaves a function that cannot run, and a harness that fails on its own extraction
# rather than on the behaviour it exists to check.
OUTCOME_FN="$(awk '/^snapshot_outcome\(\) \{/{f=1} f{print} f&&/^\}$/{exit}' "$DEPLOY")"
[ -n "$OUTCOME_FN" ] || { echo "FAIL: snapshot_outcome not found in $DEPLOY" >&2; exit 1; }
FN="$(printf '%s\n%s\n' "$OUTCOME_FN" "$(awk '/^write_evidence\(\) \{/{f=1} f{print} f&&/^\}$/{exit}' "$DEPLOY")")"
[ -n "$FN" ] || { echo "FAIL: write_evidence not found in $DEPLOY" >&2; exit 1; }
printf '%s\n' "$FN" > "${TMPDIR:-/tmp}/evidence-fn-$$.sh"
FN_FILE="${TMPDIR:-/tmp}/evidence-fn-$$.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP" "$FN_FILE"' EXIT
fails=0

# Run the extracted function in a clean shell, with the globals it reads set and
# nexus_compose and jq under the test's control.
run_case() { # <mode: ok|compose-fails|jq-fails> <evidence dir>
  CASE_MODE="$1" CASE_DIR="$2" FN_FILE="$FN_FILE" bash -c '
    set -uo pipefail
    fail() { printf "  fail: %s\n" "$*" >&2; }
    warn() { printf "  warn: %s\n" "$*" >&2; }
    ok()   { printf "  ok: %s\n" "$*" >&2; }
    DEPLOY_ID=deploy-test; TAG=t; GIT_SHA=s; GIT_BRANCH=b; IMAGES=pull
    NEXUS_ENV_FILE=/dev/null; DEPLOY_STARTED=now; LAST_SNAPSHOT=""
    EVIDENCE_DIR="$CASE_DIR"
    nexus_compose() { [ "$CASE_MODE" = "compose-fails" ] && return 1; printf "img:tag\n"; }
    if [ "$CASE_MODE" = "jq-fails" ]; then jq() { return 1; }; fi
    source "$FN_FILE"
    write_evidence success ""
  '
}

# -- Case 1: the evidence directory cannot be created ------------------------
rc=0; run_case ok /proc/nonexistent-evidence-dir >/dev/null 2>&1 || rc=$?
if [ "$rc" -ne 0 ]; then echo "ok   unwritable dir -> non-zero"
else echo "FAIL case 1: returned 0 with an unwritable evidence dir"; fails=$((fails+1)); fi

# -- Case 2: compose fails, so the image list cannot be read -----------------
d1="$TMP/c2"; mkdir -p "$d1"
rc=0; out="$(run_case compose-fails "$d1" 2>&1)" || rc=$?
if [ "$rc" -eq 0 ] && [ -f "$d1/deploy-test.json" ] && grep -qE '"images": *\[\]' "$d1/deploy-test.json"; then
  echo "ok   compose fails -> record still written, images empty"
else
  echo "FAIL case 2: rc=$rc record=$( [ -f "$d1/deploy-test.json" ] && echo written || echo missing )"
  printf '%s\n' "$out" | sed 's/^/     /'
  fails=$((fails+1))
fi

# -- Case 3: jq itself is broken, so no record can be produced ---------------
d2="$TMP/c3"; mkdir -p "$d2"
rc=0; run_case jq-fails "$d2" >/dev/null 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && [ ! -s "$d2/deploy-test.json" ]; then
  echo "ok   jq broken -> non-zero, and no half-written record"
else
  echo "FAIL case 3: rc=$rc record=$( [ -s "$d2/deploy-test.json" ] && echo written || echo empty-or-missing ) (want non-zero and no record)"
  fails=$((fails+1))
fi

[ "$fails" -eq 0 ] || { echo "$fails case(s) failed" >&2; exit 1; }
echo "all cases passed"
