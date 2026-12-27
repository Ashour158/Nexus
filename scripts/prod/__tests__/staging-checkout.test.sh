#!/usr/bin/env bash
# Exercise the exact SSH bootstrap against a local remote. No host access.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
bootstrap="$(sed -n '/# BEGIN pinned staging checkout/,/# END pinned staging checkout/p' .github/workflows/deploy-staging.yml)"
[[ "$bootstrap" == *'git merge --ff-only'* ]] || exit 1
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
cd "$fixture"
export GIT_AUTHOR_NAME=fixture GIT_COMMITTER_NAME=fixture GIT_AUTHOR_EMAIL=qa@example.invalid GIT_COMMITTER_EMAIL=qa@example.invalid
git init -q -b main upstream
commit() {
  printf '%s\n' "$2" >> "$1/version"
  git -C "$1" add version
  git -C "$1" -c commit.gpgsign=false commit -qm "$2"
}
deploy() { (cd staging && IMAGE_TAG_VALUE="$1" bash -euo pipefail -c "$bootstrap"); }
deny() {
  local old
  old="$(git -C staging rev-parse HEAD)"
  if deploy "$1"; then echo "Unexpected staging acceptance" >&2; exit 1; fi
  [[ "$(git -C staging rev-parse HEAD)" == "$old" ]]
}
commit upstream one
git clone -q upstream staging
first="$(git -C upstream rev-parse HEAD)"
commit upstream two
second="$(git -C upstream rev-parse HEAD)"
deploy "$second"
[[ "$(git -C staging rev-parse HEAD)" == "$second" ]]
deploy "$second"
deny "$first"
deny invalid
commit upstream three
third="$(git -C upstream rev-parse HEAD)"
printf 'local changes\n' >> staging/version
deny "$third"
grep -q 'local changes' staging/version
commit staging local
deny "$third"
echo 'Staging checkout accepts only clean, pinned fast-forwards.'
