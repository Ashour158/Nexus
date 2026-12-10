#!/usr/bin/env bash
# nexus_owner_url and nexus_owner_db_urls must refuse to build a passwordless URL.
#
#   bash owner-url-guard.test.sh                 # the lib.sh in this worktree
#   bash owner-url-guard.test.sh --lib PATH      # another lib.sh, e.g. the pre-image
#
# The defect this covers: with POSTGRES_PASSWORD absent, both helpers printed a
# URL with an empty password and returned 0. The URL looks like a URL, so the
# deploy carried on and the credential failure came back later as a Prisma
# connection error inside the migration container, blamed on the migration.
# A refusal has to happen where the missing setting can be named.
#
# Docker is stubbed and never needed: the guard runs before any compose call, and
# case 5 asserts exactly that by checking the stub was not invoked.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
LIB="$REPO/scripts/prod/lib.sh"
while [ $# -gt 0 ]; do case "$1" in --lib) LIB="$2"; shift 2 ;; *) echo "unknown arg $1" >&2; exit 2 ;; esac; done
[ -f "$LIB" ] || { echo "FAIL: no lib.sh at $LIB" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
: > "${DOCKER_MARKER:-/dev/null}"
cat "${STUB_JSON:-/dev/null}"
STUB
chmod +x "$TMP/bin/docker"

printf 'POSTGRES_USER=nexus\nPOSTGRES_PASSWORD=ownerpw\nNEXUS_PG_HOST_PORT=5432\n' > "$TMP/env-ok"
printf 'POSTGRES_USER=nexus\nNEXUS_PG_HOST_PORT=5432\n' > "$TMP/env-nopw"
cat > "$TMP/c1.json" <<'JSON'
{"services":{"crm":{"environment":{"CRM_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}}}}
JSON

export PATH="$TMP/bin:$PATH"
export NEXUS_TARGET_COMPOSE_FILES=(-f "$TMP/none.yml") NEXUS_COMPOSE_PROFILE=prod
export STUB_JSON="$TMP/c1.json" DOCKER_MARKER="$TMP/docker.called"

fails=0
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"
  else echo "FAIL $1: want [$2] got [$3]"; fails=$((fails + 1)); fi
}
contains() { # contains <name> <needle> <haystack>
  case "$3" in
    *"$2"*) echo "ok   $1" ;;
    *) echo "FAIL $1: output does not mention [$2]: [$3]"; fails=$((fails + 1)) ;;
  esac
}
call_lib() { # call_lib <envfile> <cmd...>
  local envfile="$1"; shift
  NEXUS_ENV_FILE="$envfile" bash -c 'source "$0" >/dev/null 2>&1; "$@"' "$LIB" "$@" 2>&1
}

URL='postgresql://nexus_app:appsecret@pgbouncer:6432/nexus_crm'

# -- 1. the good path still builds the URL, with the owner password ----------
out="$(call_lib "$TMP/env-ok" nexus_owner_url "$URL")"; rc=$?
check "with a password: exit 0" "0" "$rc"
contains "with a password: the owner password is in the URL" "nexus:ownerpw@" "$out"

# -- 2. no POSTGRES_PASSWORD in the env file: refuse, and print no URL -------
out="$(call_lib "$TMP/env-nopw" nexus_owner_url "$URL")"; rc=$?
check "no password: refused" "1" "$rc"
contains "no password: the refusal names the setting" "POSTGRES_PASSWORD" "$out"
case "$out" in
  *"@pgbouncer"*) echo "FAIL no password: a URL was printed anyway: [$out]"; fails=$((fails + 1)) ;;
  *) echo "ok   no password: no URL was printed" ;;
esac

# -- 3. the env file does not exist at all: refuse, do not guess -------------
out="$(call_lib "$TMP/does-not-exist" nexus_owner_url "$URL")"; rc=$?
check "missing env file: refused" "1" "$rc"
contains "missing env file: the refusal names the setting" "POSTGRES_PASSWORD" "$out"

# -- 4. an empty URL argument: refuse rather than print a fragment ----------
out="$(call_lib "$TMP/env-ok" nexus_owner_url "")"; rc=$?
check "empty URL: refused" "1" "$rc"

# -- 5. nexus_owner_db_urls with no password: refuse before asking compose ---
rm -f "$TMP/docker.called"
out="$(call_lib "$TMP/env-nopw" nexus_owner_db_urls)"; rc=$?
check "db_urls without a password: refused" "1" "$rc"
contains "db_urls without a password: the refusal names the setting" "POSTGRES_PASSWORD" "$out"
if [ -e "$TMP/docker.called" ]; then
  echo "FAIL db_urls without a password: docker compose was invoked before the refusal"; fails=$((fails + 1))
else
  echo "ok   db_urls without a password: refused before docker compose was invoked"
fi

# -- 6. control: with a password the helper still returns the URL ------------
out="$(call_lib "$TMP/env-ok" nexus_owner_db_urls)"; rc=$?
check "db_urls with a password: exit 0" "0" "$rc"
contains "db_urls with a password: the URL carries the password" "nexus:ownerpw@" "$out"

# -- 7. migrate.sh is the only caller of nexus_owner_url, and errexit does not
#       reach it: it runs as `run_one "$svc" || FAILED=...`, and errexit is
#       suppressed inside a function called in a || list. So a die in the
#       substitution leaves OWNER_URL empty and the function carries on. The
#       assignment must carry its own post-condition, the way deploy.sh has a
#       zero-URL guard, or the guard only prints and the failure moves on.
MIG="$REPO/scripts/prod/migrate.sh"
if grep -qE '^ *owner_url="\$\(nexus_owner_url .*\)" *\|\|' "$MIG"; then
  echo "ok   migrate.sh: the owner-URL assignment has a post-condition"
else
  echo "FAIL migrate.sh: owner_url=\$(nexus_owner_url ...) has no || post-condition, so a refusal there is carried forward"; fails=$((fails + 1))
fi
if grep -A3 -E '^ *owner_url="\$\(nexus_owner_url .*\)" *\|\|' "$MIG" | grep -q 'return 1'; then
  echo "ok   migrate.sh: the post-condition returns non-zero"
else
  echo "FAIL migrate.sh: the post-condition does not return non-zero"; fails=$((fails + 1))
fi

echo
if [ "$fails" -eq 0 ]; then printf 'all checks passed\n'; exit 0; fi
printf '%d check(s) failed\n' "$fails" >&2; exit 1
