#!/usr/bin/env bash
# nexus_owner_db_urls must return every database the compose configuration names,
# and must fail rather than return a short list.
#
#   bash owner-db-urls.test.sh              # the lib.sh in this worktree
#   bash owner-db-urls.test.sh --lib PATH   # another lib.sh, e.g. the pre-image
#
# The docker command is stubbed, so this runs anywhere. What it proves is the
# parse and the refusal, not that docker compose works on the host.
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
case "${STUB_MODE:-ok}" in
  fail)  exit 1 ;;
  empty) exit 0 ;;
  *)     cat "$STUB_JSON" ;;
esac
STUB
chmod +x "$TMP/bin/docker"
printf 'POSTGRES_USER=nexus\nPOSTGRES_PASSWORD=ownerpw\nNEXUS_PG_HOST_PORT=5432\n' > "$TMP/env"

export PATH="$TMP/bin:$PATH" NEXUS_ENV_FILE="$TMP/env"
export NEXUS_TARGET_COMPOSE_FILES=(-f "$TMP/none.yml") NEXUS_COMPOSE_PROFILE=prod

fails=0
# pipefail is on inside the subshell because the callers that matter run under
# it: the cold start gate sets `set -uo pipefail` and sources this library. A
# harness without pipefail cannot see a matching check that reports failure
# because the writer got EPIPE.
run() { STUB_MODE="$1" STUB_JSON="${2:-/dev/null}" bash -c 'set -o pipefail; source "$0" >/dev/null 2>&1; nexus_owner_db_urls' "$LIB"; }

# -- Case 1: three databases, two of them invisible to the old filter --------
cat > "$TMP/c1.json" <<'JSON'
{"services":{
 "crm":{"environment":{"CRM_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}},
 "legacy":{"environment":{"LEGACY_DATABASE_URL":"postgresql://nexus_app:pa/ss@pgbouncer:6432/legacy_store"}},
 "fin":{"environment":{"FIN_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus-fin-eu"}}}}
JSON
out="$(run ok "$TMP/c1.json")"; rc=$?
names="$(printf '%s\n' "$out" | sed -E 's#.*/([^/?]+)$#\1#' | sort | tr '\n' ' ')"
if [ "$rc" -eq 0 ] && [ "$(printf '%s\n' "$out" | grep -c .)" -eq 3 ] \
   && [ "$names" = "legacy_store nexus-fin-eu nexus_crm " ]; then
  echo "ok   three databases, including a non-nexus name and one with a dash"
else
  echo "FAIL case 1: rc=$rc names='$names' (want legacy_store nexus-fin-eu nexus_crm)"; fails=$((fails+1))
fi

# -- Case 2: compose config fails -------------------------------------------
out="$(run fail)"; rc=$?
if [ "$rc" -ne 0 ] && [ -z "$out" ]; then echo "ok   compose config fails -> non-zero, nothing printed"
else echo "FAIL case 2: rc=$rc out='$out' (want non-zero and no output)"; fails=$((fails+1)); fi

# -- Case 3: compose config is empty ----------------------------------------
out="$(run empty)"; rc=$?
if [ "$rc" -ne 0 ] && [ -z "$out" ]; then echo "ok   empty config -> non-zero, nothing printed"
else echo "FAIL case 3: rc=$rc out='$out' (want non-zero and no output)"; fails=$((fails+1)); fi

# -- Case 4: a single database still comes back -----------------------------
cat > "$TMP/c4.json" <<'JSON'
{"services":{"a":{"environment":{"U":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}}}}
JSON
out="$(run ok "$TMP/c4.json")"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$out" | grep -q '/nexus_crm$'; then
  echo "ok   single database still returns"
else echo "FAIL case 4: rc=$rc out='$out'"; fails=$((fails+1)); fi

# -- Case 5: a credential-less URL is valid and must not be refused ---------
# postgresql://host:port/db without credentials is a legal PostgreSQL URI, and
# docker-compose.yml carries one as KC_DB_URL for Keycloak, jdbc: prefix and all.
# The text scan used to anchor on "@", so this shape passed through unsubstituted
# and the whole URL was compared against a database name, which failed the deploy
# with "mentions database 'postgresql://pgbouncer:6432/nexus' but the parse did
# not return it". The anchor is now "://".
cat > "$TMP/c5.json" <<'JSON'
{"services":{
 "kc":{"environment":{"KC_DB_URL":"jdbc:postgresql://pgbouncer:6432/nexus"}},
 "crm":{"environment":{"CRM_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}}}}
JSON
out="$(run ok "$TMP/c5.json")"; rc=$?
names5="$(printf '%s\n' "$out" | sed -E 's#.*/([^/?]+)$#\1#' | sort | tr '\n' ' ')"
if [ "$rc" -eq 0 ] && [ "$names5" = "nexus nexus_crm " ]; then
  echo "ok   a credential-less URL contributes its database instead of failing the run"
else echo "FAIL case 5: rc=$rc names='$names5' (want 'nexus nexus_crm ')"; fails=$((fails+1)); fi

# -- Case 6: a URL with no path at all still refuses ------------------------
# This is the shape the new anchor leaves unmatched on purpose. If it ever
# started contributing an empty name, the cross-check would pass on a partial
# list and the deploy would report success on an estate it did not cover.
cat > "$TMP/c6.json" <<'JSON'
{"services":{
 "crm":{"environment":{"CRM_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}},
 "bare":{"environment":{"BARE_URL":"postgresql://pgbouncer:6432"}}}}
JSON
out="$(run ok "$TMP/c6.json")"; rc=$?
if [ "$rc" -ne 0 ] && [ -z "$out" ]; then
  echo "ok   a URL with no path refuses instead of contributing an empty name"
else echo "FAIL case 6: rc=$rc out='$out' (want non-zero and no output)"; fails=$((fails+1)); fi

# -- Case 7: a document larger than a pipe buffer still agrees --------------
# The reverse cross-check used to be `printf ... | grep -q`. grep -q exits at the
# first match, the writer gets EPIPE, and under pipefail a MATCHING check reports
# failure - but only once the document is bigger than the pipe buffer, which is
# why it passed every small case and failed in the cold start gate on a real
# compose document. This case builds one far larger than 64 KiB.
python3 - "$TMP/c7.json" <<'PYBIG'
import json, sys
pad = "x" * 2048
svcs = {}
for i in range(60):
    svcs["svc%02d" % i] = {"environment": {"PAD": pad, "U": "postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}}
svcs["kc"] = {"environment": {"KC_DB_URL": "jdbc:postgresql://pgbouncer:6432/nexus"}}
# Pretty-printed, because that is what `docker compose config --format json`
# emits: one line per value. grep -q matches early in that shape and exits while
# the writer still has the rest of the document to push.
json.dump({"services": svcs}, open(sys.argv[1], "w"), indent=2)
PYBIG
out="$(run ok "$TMP/c7.json")"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$out" | grep -q '/nexus_crm$' && printf '%s\n' "$out" | grep -q '/nexus$'; then
  echo "ok   a document larger than a pipe buffer still agrees and returns both databases"
else echo "FAIL case 7: rc=$rc lines=$(printf '%s\n' "$out" | grep -c .)"; fails=$((fails+1)); fi

# -- Case 8: POSTGRES_DB lives in the compose document, not the dotenv ------
# The cold start gate's runtime dotenv is generated by secrets-init.sh, which
# writes no POSTGRES_DB at all ($TMP/env above is that shape). Reading the name
# from the file alone left it empty, nothing was skipped, and the policies gate
# failed on the base database twice. The name must come from the postgres
# service's own environment when the dotenv has none.
cat > "$TMP/c8.json" <<'JSON'
{"services":{
 "postgres":{"environment":{"POSTGRES_DB":"nexus","POSTGRES_USER":"nexus"}},
 "crm":{"environment":{"CRM_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}},
 "keycloak":{"environment":{"KC_DB_URL":"jdbc:postgresql://pgbouncer:6432/nexus"}}}}
JSON
out="$(run ok "$TMP/c8.json")"; rc=$?
if [ "$rc" -eq 0 ] && [ "$(printf '%s\n' "$out" | grep -c .)" -eq 1 ] \
   && printf '%s\n' "$out" | grep -q '/nexus_crm$'; then
  echo "ok   base database named only by the postgres service is skipped, the service database is not"
else
  echo "FAIL case 8: rc=$rc out='$(printf '%s' "$out" | tr '\n' ' ')' (want nexus_crm only)"; fails=$((fails+1))
fi

# -- Case 9: the same, with the environment block in compose's list shape ---
cat > "$TMP/c9.json" <<'JSON'
{"services":{
 "postgres":{"environment":["POSTGRES_DB=nexus","POSTGRES_USER=nexus"]},
 "crm":{"environment":{"CRM_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus_crm"}}}}
JSON
out="$(run ok "$TMP/c9.json")"; rc=$?
if [ "$rc" -eq 0 ] && [ "$(printf '%s\n' "$out" | grep -c .)" -eq 1 ] \
   && printf '%s\n' "$out" | grep -q '/nexus_crm$'; then
  echo "ok   list-shaped environment: the base database is skipped the same way"
else
  echo "FAIL case 9: rc=$rc out='$(printf '%s' "$out" | tr '\n' ' ')' (want nexus_crm only)"; fails=$((fails+1))
fi

# -- Case 10: a service's datasource URL names the base database ------------
# Then it is a service database by identity and must stay in the list: the skip
# is for the cluster's default database, not for a database that looks empty.
cat > "$TMP/c10.json" <<'JSON'
{"services":{
 "postgres":{"environment":{"POSTGRES_DB":"nexus"}},
 "legacy":{"environment":{"LEGACY_DATABASE_URL":"postgresql://nexus_app:secret@pgbouncer:6432/nexus"}}}}
JSON
out="$(run ok "$TMP/c10.json")"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s\n' "$out" | grep -q '/nexus$'; then
  echo "ok   a service that uses the base database keeps it in the list"
else
  echo "FAIL case 10: rc=$rc out='$(printf '%s' "$out" | tr '\n' ' ')' (want nexus present)"; fails=$((fails+1))
fi

[ "$fails" -eq 0 ] || { echo "$fails case(s) failed" >&2; exit 1; }
echo "all cases passed"
