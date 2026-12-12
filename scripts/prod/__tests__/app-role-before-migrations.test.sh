#!/usr/bin/env bash
# The application role exists before the migration that writes a policy naming it.
#
#   bash app-role-before-migrations.test.sh
#
# WHY THIS EXISTS. On 2026-12-12 the cold start gate (run 49011967135, commit
# 4735cc6d) stopped in its migration phase:
#
#   approval-service: migration failed
#   ERROR: role "nexus_app" does not exist
#   CONTEXT: CREATE POLICY tenant_isolation_via_request ON "ApprovalStep" ... TO nexus_app
#
# The deploy migrates the services before it installs the role, so the first
# service migration that binds a policy to nexus_app cannot apply to a database
# nobody has deployed to. Two halves here, because either alone is weak:
#
#   structural  both deploy paths invoke the role file before they migrate, so
#               deleting the line turns this red
#   behavioural on a real database, a policy naming nexus_app fails without the
#               role and applies with it, which is the exact failure mode
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
ROLE_FILE="$REPO/infrastructure/postgres/migrations/20261210120200_app_role.sql"
fails=0
pass() { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; fails=$((fails + 1)); }

echo "== the role file carries no password"
# If this file ever starts setting a password, running it once per service would
# rotate the credential the running stack holds, which is the deploy-path defect
# this ordering exists to avoid.
if grep -qiE '^\s*(ALTER|CREATE)\s+ROLE[^;]*PASSWORD' "$ROLE_FILE"; then
  bad "the role file sets a password; running it per service would rotate the credential"
else
  pass "no PASSWORD statement in $(basename "$ROLE_FILE")"
fi

echo "== both deploy paths install the role before they migrate"
for script in "$REPO/scripts/prod/migrate.sh" "$REPO/scripts/migrate-all.sh"; do
  name="$(basename "$script")"
  role_line="$(grep -n '20261210120200_app_role.sql' "$script" | head -1 | cut -d: -f1)"
  if [ -z "$role_line" ]; then
    bad "$name does not install the application role at all"
    continue
  fi
  # The call that actually runs the migrations, not a string that mentions one:
  # migrate.sh executes inside a compose run, migrate-all.sh calls prisma
  # directly. Both must come after the role.
  migrate_line="$(grep -nE '^\s*(out=)?.*(nexus_compose run|pnpm prisma migrate deploy)' "$script" | grep -v '^\s*#' | head -1 | cut -d: -f1)"
  if [ -z "$migrate_line" ]; then
    bad "$name: no migrate call found to order against"
  elif [ "$role_line" -lt "$migrate_line" ]; then
    pass "$name installs the role (line $role_line) before migrating (line $migrate_line)"
  else
    bad "$name migrates at line $migrate_line but installs the role at line $role_line"
  fi
done

echo "== the role install reaches the database from where it runs"
# The first version of the deploy fix asserted only line order, and the command
# it ordered could not reach a database: it used the service URL, whose host is
# the compose service name `postgres`, on the host, where that name does not
# resolve. Every service then failed with 'could not translate host name'. So the
# assertion here is about the URL the script actually builds, taken from the
# script rather than re-typed, evaluated with the same lib.sh the script uses.
role_line="$(grep -n 'role_url=' "$REPO/scripts/prod/migrate.sh" | head -1 | cut -d: -f1)"
if [ -z "$role_line" ]; then
  bad "migrate.sh builds no host-reachable URL for the role install; it must not reuse the service's URL"
else
  pass "migrate.sh builds a dedicated role URL (line $role_line)"
  TMPENV="$(mktemp -d)"
  printf 'POSTGRES_USER=nexus\nPOSTGRES_PASSWORD=ownerpw\nNEXUS_PG_HOST_PORT=5432\n' > "$TMPENV/env"
  role_url="$(
    set -e
    export NEXUS_ENV_FILE="$TMPENV/env"
    # shellcheck disable=SC1090
    . "$REPO/scripts/prod/lib.sh"
    app_url="postgresql://nexus_app:apppw@postgres:5432/nexus_auth"
    # The lines that build it, not only the last one: the database name is
    # assigned on the line before the URL.
    db_line="$(grep -n 'role_db=' "$REPO/scripts/prod/migrate.sh" | head -1 | cut -d: -f1)"
    eval "$(sed -n "${db_line},${role_line}p" "$REPO/scripts/prod/migrate.sh" | sed 's/^[[:space:]]*//')"
    printf '%s' "$role_url"
  )" || role_url=""
  rm -rf "$TMPENV"
  if [ -z "$role_url" ]; then
    bad "the role URL could not be evaluated from the script's own line"
  else
    role_host="$(printf '%s' "$role_url" | sed -E 's#^[a-z]+://[^@]*@##; s#[:/].*$##')"
    case "$role_host" in
      postgres|pgbouncer|localhost)
        bad "the role URL points at '$role_host', which does not resolve from the host the deploy runs on"
        ;;
      127.0.0.1|"${NEXUS_TARGET_DB_HOST:-127.0.0.1}")
        pass "the role URL uses the host-reachable address '$role_host'"
        ;;
      *)
        warn_note="role URL host is '$role_host'; only a host-reachable address works from here"
        printf '  note %s\n' "$warn_note"
        ;;
    esac
    case "$role_url" in
      *"/nexus_auth"*) pass "the role URL keeps the service's database name" ;;
      *) bad "the role URL lost the database name: $role_url" ;;
    esac
    # And the install must use that URL. A host-reachable URL that nobody passes
    # to psql fixes nothing: the first version of this fix had the right shape
    # and the wrong argument.
    install_url="$(awk -v start="$role_line" 'NR > start && /psql /{ for (i=1;i<=NF;i++) { v=$i; gsub(/"/,"",v); if (v ~ /^\$/) { print v; exit } } }' "$REPO/scripts/prod/migrate.sh")"
    case "$install_url" in
      '$role_url') pass "the install passes the role URL to psql, not the service's" ;;
      '') bad "no psql invocation found after the role URL is built" ;;
      *) bad "the install passes $install_url to psql, not the host-reachable role URL" ;;
    esac
  fi
fi

echo "== on a database nobody has deployed to"
PSQL_URL="${NEXUS_TEST_OWNER_URL:-postgresql://postgres:postgres@127.0.0.1:5432/postgres}"
if ! command -v psql >/dev/null 2>&1; then
  echo "  skip behavioural half: psql is not installed here"
elif ! psql "$PSQL_URL" -tAc 'SELECT 1' >/dev/null 2>&1; then
  echo "  skip behavioural half: no database reachable at $PSQL_URL"
else
  db="nexus_app_role_order_$$"
  # Only the scratch database is dropped. The nexus_app role is never dropped
  # here: it is a cluster object the rest of the job uses, and a test that
  # cleans up by deleting it would break steps that run after this one.
  cleanup() { psql "$PSQL_URL" -q -c "DROP DATABASE IF EXISTS $db" >/dev/null 2>&1 || true; }
  trap cleanup EXIT
  psql "$PSQL_URL" -q -c "DROP DATABASE IF EXISTS $db" >/dev/null 2>&1
  psql "$PSQL_URL" -q -c "CREATE DATABASE $db" >/dev/null
  db_url="$(printf '%s' "$PSQL_URL" | sed -E "s#/[^/?]+(\?|$)#/$db\1#")"
  absent_role="nexus_absent_$$"

  psql "$db_url" -q -v ON_ERROR_STOP=1 -c 'CREATE TABLE probe (id int, "tenantId" text)' >/dev/null
  if err="$(psql "$db_url" -q -v ON_ERROR_STOP=1 -c \
        "CREATE POLICY tenant_isolation ON probe TO $absent_role USING (\"tenantId\" = current_setting('app.current_tenant_id', true))" 2>&1)"; then
    bad "a policy naming an absent role was accepted; the premise is wrong"
  elif grep -q "role \"$absent_role\" does not exist" <<< "$err"; then
    pass "a policy naming an absent role is refused with 'role \"...\" does not exist'"
  else
    bad "the policy failed for a different reason than the missing role: $err"
  fi

  if psql "$db_url" -q -v ON_ERROR_STOP=1 -f "$ROLE_FILE" >/dev/null 2>&1; then
    pass "the role file installs on an empty database"
  else
    bad "the role file failed on an empty database"
  fi
  if [ "$(psql "$db_url" -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app'")" = "1" ]; then
    pass "nexus_app exists after the role file runs"
  else
    bad "nexus_app does not exist after the role file runs"
  fi
  if psql "$db_url" -q -v ON_ERROR_STOP=1 -c \
       "CREATE POLICY tenant_isolation ON probe TO nexus_app USING (\"tenantId\" = current_setting('app.current_tenant_id', true))" >/dev/null 2>&1; then
    pass "with the role installed first, the same policy applies"
  else
    bad "the policy still fails after the role is installed"
  fi
fi

if [ "$fails" -ne 0 ]; then
  printf '\nFAILED: %s check(s)\n' "$fails" >&2
  exit 1
fi
echo "all checks passed"
