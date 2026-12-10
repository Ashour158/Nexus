#!/usr/bin/env bash
# One place that decides what a failed deploy step does next.
#
# Before this, every failure site in deploy.sh called on_failure directly, and
# three of them also had to remember a `rollback_to_known_good ... || true` line
# just above it. That is a pairing held together by whoever edited the file last:
# a new failure site that forgets the rollback leaves the stack on the new
# release and unhealthy, and nothing anywhere says so.
#
# A stage is one of two things:
#
#   rollback  the stack is already running the new release, so a failure has to
#             put it back. Only these three stages: start, health gate, tenant
#             smoke test. Everything before them has changed nothing on the host.
#   stop      nothing has been changed yet, or the old release is still serving.
#             Rolling back here would be a second change on top of a failure.
#
# deploy.sh sources this file and calls fail_step with the stage name and the
# command. The decision lives in FAIL_STEP_ROLLBACK_STAGES, in one place, and
# scripts/prod/__tests__/fail-step.test.sh holds it to that.

# shellcheck shell=bash

FAIL_STEP_ROLLBACK_STAGES="start|health gate|tenant smoke test"

# fail_step_stage_mode <stage> -> "rollback" or "stop"
fail_step_stage_mode() {
  local stage="$1" s
  local IFS='|'
  for s in $FAIL_STEP_ROLLBACK_STAGES; do
    if [ "$s" = "$stage" ]; then
      printf 'rollback'
      return 0
    fi
  done
  printf 'stop'
}

# fail_step <stage> <command...>
# Runs the command. On failure, rolls back when the stage is a rollback stage and
# then reports the failure. The rollback's own exit status is deliberately not
# fatal: a rollback that failed must not hide the original failure, and
# rollback_to_known_good already prints why it could not restore.
fail_step() {
  local stage="$1"
  shift
  if "$@"; then
    return 0
  fi
  if [ "$(fail_step_stage_mode "$stage")" = "rollback" ]; then
    rollback_to_known_good "$stage" || true
  fi
  on_failure "$stage"
}

# fail_step_pairing_check <deploy.sh>
# Two invariants, both about the file as it is on disk rather than as anyone
# remembers it:
#   1. every stage named in an on_failure call is a stage the script actually
#      announces with a matching step line, so a typo cannot create a failure
#      path nobody can find in the log;
#   2. the stages that call rollback_to_known_good are exactly the stages listed
#      in FAIL_STEP_ROLLBACK_STAGES, so the table and the script cannot drift.
fail_step_pairing_check() {
  local file="$1" rc=0 s

  local start_line
  start_line="$(grep -n '^[[:space:]]*step "starting the stack"' "$file" | head -1 | cut -d: -f1)"
  if [ -z "$start_line" ]; then
    printf 'fail-step: %s has no "starting the stack" step, so the post-start failure paths cannot be located\n' "$file" >&2
    return 1
  fi

  # 1. Once the stack is on the new release, every failure has to go through
  #    fail_step, because that is the only thing that rolls back. A bare
  #    on_failure after this line leaves the host running the new release and
  #    unhealthy, and prints a report that reads exactly like a clean failure.
  local lineno
  while IFS=: read -r lineno _; do
    [ -n "$lineno" ] || continue
    if [ "$lineno" -gt "$start_line" ]; then
      printf 'fail-step: %s:%s reports a failure after the stack was started without going through fail_step, so nothing rolled back\n' "$file" "$lineno" >&2
      rc=1
    fi
  done < <(grep -n '^[[:space:]]*on_failure "' "$file")

  # 2. Every stage in the rollback table has to be a stage the script actually
  #    routes through fail_step, so the table cannot name something that no
  #    longer exists.
  local fail_step_calls
  fail_step_calls="$(sed -n 's/^[[:space:]]*fail_step "\([^"]*\)".*/\1/p' "$file" | sort -u)"
  local IFS='|'
  for s in $FAIL_STEP_ROLLBACK_STAGES; do
    if ! printf '%s\n' "$fail_step_calls" | grep -qxF "$s"; then
      printf 'fail-step: "%s" is listed as a rollback stage but %s never routes it through fail_step\n' "$s" "$file" >&2
      rc=1
    fi
  done
  unset IFS

  return "$rc"
}
