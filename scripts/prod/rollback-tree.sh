#!/usr/bin/env bash
# Restore the working tree to the commit a release was recorded at.
#
# rollback.sh restores images. The compose files, the Caddyfile, kong.yml, the
# gateway router config and the rest are bind-mounted from the checkout rather
# than baked into the release image, so restoring images alone leaves every one of
# them at the new revision: the old containers come back up under the new
# orchestration, reading new config. That is half a rollback.
#
# This is the other half. It refuses rather than forcing in three cases, because
# each is worse than a rollback that stops and says why:
#
#   - a dirty tree: a reset would destroy edits someone made on the host to keep
#     the site up, and on a host those edits may be the only copy;
#   - a commit that is not in the clone after a fetch: a force-push or a rebase
#     means the recorded state cannot be restored, and resetting to something
#     adjacent is a different release wearing the old name;
#   - no recorded commit at all: there is nothing to restore to.
#
# Sourced by scripts/rollback.sh, so both the registry path and the build-on-host
# path behave the same way.

# shellcheck shell=bash

rollback_tree_restore() {
  local commit="${1:-}"

  if [ -z "$commit" ]; then
    printf 'rollback: no recorded commit to restore; refusing to move the tree\n' >&2
    return 1
  fi

  if ! git rev-parse --git-dir >/dev/null 2>&1; then
    printf 'rollback: not inside a git clone, so the tree cannot be restored to %s\n' "$commit" >&2
    return 1
  fi

  local dirty
  dirty="$(git status --porcelain 2>/dev/null)"
  if [ -n "$dirty" ]; then
    printf 'rollback: refusing to reset the working tree, it has uncommitted changes:\n' >&2
    printf '%s\n' "$dirty" | sed 's/^/    /' >&2
    printf 'rollback: a reset would destroy them, and on a host those edits may be the only copy.\n' >&2
    printf 'rollback: commit or stash them, or restore the tree by hand, then run the rollback again.\n' >&2
    return 1
  fi

  git fetch --all --quiet >/dev/null 2>&1 || true
  if ! git cat-file -e "${commit}^{commit}" 2>/dev/null; then
    printf 'rollback: recorded commit %s is not in this clone after a fetch.\n' "$commit" >&2
    printf 'rollback: a force-push or a rebase may have removed it. Restoring something adjacent\n' >&2
    printf 'rollback: would deploy a different release under the recorded name, so this stops here.\n' >&2
    return 1
  fi

  if ! git reset --hard "$commit" >/dev/null 2>&1; then
    printf 'rollback: git reset --hard %s failed; the tree was not moved\n' "$commit" >&2
    return 1
  fi

  printf '→ working tree restored to %s\n' "$(git rev-parse --short HEAD 2>/dev/null || printf '%s' "$commit")"
  return 0
}
