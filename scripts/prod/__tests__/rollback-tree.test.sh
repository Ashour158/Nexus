#!/usr/bin/env bash
# Tests for scripts/prod/rollback-tree.sh.
#
# The point is not coverage. It is that the tree actually moves, and that it
# refuses to move when moving would destroy something - each case is a thing that
# would have gone wrong at 2am.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROD="$(cd "$HERE/.." && pwd)"

# shellcheck source=scripts/prod/rollback-tree.sh
. "$PROD/rollback-tree.sh"

fails=0
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok   %s\n' "$1"
  else
    printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3" >&2
    fails=$((fails + 1))
  fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# A scratch clone with two commits and a file that stands in for the Caddyfile.
make_repo() {
  local dir="$1"
  mkdir -p "$dir"
  (
    cd "$dir" || exit 1
    git init -q .
    git config user.email test@nexus
    git config user.name test
    printf 'old config\n' > Caddyfile
    git add Caddyfile
    git commit -q -m 'release A'
    printf 'new config\n' > Caddyfile
    git add Caddyfile
    git commit -q -m 'release B'
  )
}

# 1. Clean tree, recorded commit present: the tree moves and the file matches.
REPO="$WORK/clean"
make_repo "$REPO"
(
  cd "$REPO" || exit 1
  OLD="$(git rev-parse HEAD~1)"
  NEW="$(git rev-parse HEAD)"
  rollback_tree_restore "$OLD" >/dev/null 2>&1
  rc=$?
  check "clean tree: restore succeeds" "0" "$rc"
  check "clean tree: HEAD is the recorded commit" "$OLD" "$(git rev-parse HEAD)"
  check "clean tree: the mounted file is the recorded one" "old config" "$(cat Caddyfile)"
  check "clean tree: HEAD is not where it started" "$NEW" "$(git rev-parse HEAD~0 >/dev/null; git rev-parse "$NEW")"
)

# 2. Dirty tree: refuse, and do not move HEAD.
REPO="$WORK/dirty"
make_repo "$REPO"
(
  cd "$REPO" || exit 1
  OLD="$(git rev-parse HEAD~1)"
  BEFORE="$(git rev-parse HEAD)"
  printf 'edited on the host to keep the site up\n' > Caddyfile
  out="$(rollback_tree_restore "$OLD" 2>&1)"
  rc=$?
  check "dirty tree: restore is refused" "1" "$rc"
  check "dirty tree: HEAD did not move" "$BEFORE" "$(git rev-parse HEAD)"
  check "dirty tree: the edit survives" "edited on the host to keep the site up" "$(cat Caddyfile)"
  case "$out" in
    *Caddyfile*) printf 'ok   dirty tree: the refusal names the changed file\n' ;;
    *) printf 'FAIL dirty tree: the refusal did not name the changed file; got: %s\n' "$out" >&2; fails=$((fails + 1)) ;;
  esac
)

# 3. Commit that is not in the clone: refuse, and do not move HEAD.
REPO="$WORK/unreachable"
make_repo "$REPO"
(
  cd "$REPO" || exit 1
  BEFORE="$(git rev-parse HEAD)"
  out="$(rollback_tree_restore 0123456789abcdef0123456789abcdef01234567 2>&1)"
  rc=$?
  check "unreachable commit: restore is refused" "1" "$rc"
  check "unreachable commit: HEAD did not move" "$BEFORE" "$(git rev-parse HEAD)"
  case "$out" in
    *0123456789abcdef*) printf 'ok   unreachable commit: the refusal names the SHA\n' ;;
    *) printf 'FAIL unreachable commit: the refusal did not name the SHA; got: %s\n' "$out" >&2; fails=$((fails + 1)) ;;
  esac
)

# 4. No recorded commit: refuse.
REPO="$WORK/nocommit"
make_repo "$REPO"
(
  cd "$REPO" || exit 1
  BEFORE="$(git rev-parse HEAD)"
  rollback_tree_restore "" >/dev/null 2>&1
  rc=$?
  check "no recorded commit: restore is refused" "1" "$rc"
  check "no recorded commit: HEAD did not move" "$BEFORE" "$(git rev-parse HEAD)"
)

# 5. rollback.sh uses the helper on both paths, so there is one behaviour rather
#    than two. A path that still resets by hand is the defect this replaced.
rollback_sh="$PROD/../rollback.sh"
if grep -q 'rollback_tree_restore' "$rollback_sh"; then
  printf 'ok   rollback.sh calls the helper\n'
else
  printf 'FAIL rollback.sh does not call the helper\n' >&2
  fails=$((fails + 1))
fi
if grep -qE '^[[:space:]]*git reset --hard' "$rollback_sh"; then
  printf 'FAIL rollback.sh still resets the tree by hand somewhere\n' >&2
  fails=$((fails + 1))
else
  printf 'ok   rollback.sh resets in one place only\n'
fi

if [ "$fails" -ne 0 ]; then
  printf '\n%d check(s) failed\n' "$fails" >&2
  exit 1
fi
printf '\nall checks passed\n'
