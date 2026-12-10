#!/usr/bin/env bash
# Nexus — apply every service's committed Prisma migrations, from the tree.
#
# This replaces a hardcoded array of eleven services that named one that no
# longer existed (contacts-service) and missed twenty-two that did. It exited 0
# whatever happened, because each failure was swallowed by `|| echo Warning`.
# A partial migration that reports success is worse than no migration at all.
#
# What it does now:
#   - the service list comes from the prisma/schema.prisma files actually in the
#     tree, checked against an explicit recorded order in
#     scripts/db/migration-manifest.sh; a schema that exists but is not in the
#     list is a hard error, and so is a listed service that no longer exists
#   - each schema is migrated with `prisma migrate deploy`, then verified with
#     `prisma migrate status`; a schema whose migrations did not land is a
#     failure even when the deploy command itself exited 0
#   - any failure makes the whole run exit non-zero and names the schema
#   - schemas that exist but are not part of the production stack are skipped
#     out loud, with the recorded reason, never silently
#
#   scripts/db-migrate-all.sh                          # the production stack
#   scripts/db-migrate-all.sh --dry-run                # plan only, changes nothing
#   scripts/db-migrate-all.sh --all                    # include not-in-stack schemas
#   scripts/db-migrate-all.sh --only crm-service,metadata-service
#   scripts/db-migrate-all.sh --env-file /etc/nexus/prod.env --receipt /tmp/migrate.json
#   scripts/db-migrate-all.sh --no-bootstrap           # refuse to create a schema
#
# Empty databases: twenty-five of the thirty-three services ship migration
# histories that do not replay on an empty database (duplicate baselines, and
# later migrations that recreate objects an earlier one made). On an EMPTY
# database only, this driver creates the schema from the committed
# schema.prisma with `prisma db push` and then records every committed migration
# as applied, so the database matches the schema and future migrations deploy
# normally. It never does this to a database that already has tables: that case
# is reported as the failure it is, because a bootstrap there could destroy data.
# --no-bootstrap turns the empty-database path off and fails instead.
#
# Needs node + the repository's dependencies ($PRISMA_BIN). In production the
# deploy path uses scripts/prod/migrate.sh instead, which runs the same list and
# order inside one-off containers; this script is the host/CI driver.
#
# Exit codes: 0 every selected schema migrated and verified, 1 at least one
# schema failed or could not be verified, 2 the manifest or arguments are wrong.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/db/migration-manifest.sh
. "$HERE/db/migration-manifest.sh"
ROOT="$(manifest_repo_root)"

ENV_FILE="${NEXUS_ENV_FILE:-/etc/nexus/prod.env}"
DRY_RUN=0
BOOTSTRAP=1
SCOPE="stack"
ONLY=""
RECEIPT=""

die() { printf '\nerror: %s\n' "$*" >&2; exit 2; }
say() { printf '%s\n' "$*"; }

usage() { sed -n '2,44p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --all) SCOPE="all"; shift ;;
    --no-bootstrap) BOOTSTRAP=0; shift ;;
    --only) ONLY="${2:?--only needs a comma-separated list}"; shift 2 ;;
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift 2 ;;
    --receipt) RECEIPT="${2:?--receipt needs a path}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

# ─── value lookup ───────────────────────────────────────────────────────────
# A variable already exported wins (that is how CI passes them); otherwise read
# it from the runtime env file. Never print the value: it carries a password.
dotenv_value() {
  local key="$1" file="$2" line val
  [ -f "$file" ] || return 0
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" | tail -n1 || true)"
  [ -n "$line" ] || return 0
  val="${line#*=}"
  val="${val%$'\r'}"
  # strip one layer of matching quotes
  case "$val" in
    \"*\") val="${val#\"}"; val="${val%\"}" ;;
    \'*\') val="${val#\'}"; val="${val%\'}" ;;
  esac
  printf '%s' "$val"
}

value_for() {
  local key="$1" from_env from_file
  from_env="$(printenv "$key" 2>/dev/null || true)"
  [ -n "$from_env" ] && { printf '%s' "$from_env"; return 0; }
  from_file="$(dotenv_value "$key" "$ENV_FILE")"
  printf '%s' "$from_file"
}


# ─── empty-database probe and bootstrap ─────────────────────────────────────
# True only when the target database has no tables at all. Deliberately narrow:
# anything else is treated as "not empty", so a database with data is never
# touched by the bootstrap path.
db_is_empty() {
  local schema="$1" var="$2" url="$3" out rc
  local probe
  probe="DO \$\$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()) THEN RAISE EXCEPTION 'NEXUS_DB_NOT_EMPTY'; END IF; END \$\$;"
  out="$(printf '%s' "$probe" | env "$var=$url" $PRISMA_BIN db execute --stdin --schema "$schema" 2>&1)" && rc=0 || rc=$?
  if [ "$rc" -eq 0 ]; then
    return 0   # empty
  fi
  if printf '%s' "$out" | grep -q 'NEXUS_DB_NOT_EMPTY'; then
    return 1   # has tables
  fi
  # Neither empty nor provably non-empty: the probe itself failed (bad URL, no
  # server). Report that rather than guessing.
  printf '%s\n' "$out" | tail -n 3 >&2
  return 2
}

bootstrap_empty_database() {
  local svc="$1" schema="$2" var="$3" url="$4" dir name
  say "  BUILD $svc: empty database — creating the schema from schema.prisma"
  if ! (cd "$(dirname "$schema")/.." && env "$var=$url" $PRISMA_BIN db push --skip-generate --schema prisma/schema.prisma >/tmp/nexus-bootstrap.$$ 2>&1); then
    printf '%s\n' "$(tail -n 8 /tmp/nexus-bootstrap.$$)" | sed 's/^/          /' >&2
    rm -f /tmp/nexus-bootstrap.$$
    return 1
  fi
  rm -f /tmp/nexus-bootstrap.$$
  # Record the committed history so later migrations deploy on top of it.
  for dir in "$(dirname "$schema")"/migrations/*/; do
    [ -d "$dir" ] || continue
    name="$(basename "$dir")"
    [ -f "$dir/migration.sql" ] || continue
    if ! (cd "$(dirname "$schema")/.." && env "$var=$url" $PRISMA_BIN migrate resolve --applied "$name" --schema prisma/schema.prisma >/dev/null 2>&1); then
      say "          could not record migration $name as applied"
      return 1
    fi
  done
  return 0
}

# ─── selection ──────────────────────────────────────────────────────────────
manifest_verify || exit 2

if [ -n "$ONLY" ]; then
  SELECTED=""
  IFS=',' read -r -a want <<< "$ONLY"
  for svc in "${want[@]}"; do
    svc="${svc// /}"
    [ -n "$svc" ] || continue
    printf '%s\n' "${MIGRATION_ORDER[@]}" | grep -qx "$svc" \
      || die "'$svc' is not in the migration manifest; nothing was migrated"
    SELECTED="$SELECTED $svc"
  done
  SELECTED="${SELECTED# }"
elif [ "$SCOPE" = "all" ]; then
  SELECTED="$(manifest_services_all)"
else
  SELECTED="$(manifest_services_in_stack)"
fi

[ -n "$SELECTED" ] || die "nothing selected to migrate"

say "repository:   $ROOT"
say "env file:     $ENV_FILE"
say "manifest:     $(printf '%s\n' "${MIGRATION_ORDER[@]}" | wc -l | tr -d ' ') schemas recorded, $(manifest_discovered | wc -l | tr -d ' ') in the tree"
say "selected:     $(printf '%s\n' $SELECTED | wc -l | tr -d ' ') schema(s), $( [ "$SCOPE" = "all" ] && echo 'including not-in-stack' || echo 'production stack only' )"

SKIPPED="$(manifest_services_not_in_stack)"
if [ "$SCOPE" != "all" ] && [ -n "$SKIPPED" ]; then
  say ""
  say "not migrated (recorded as outside the production stack):"
  for svc in $SKIPPED; do
    say "  $svc — $(manifest_reason_for_skip "$svc")"
  done
fi
say ""

command -v npx >/dev/null 2>&1 || die "npx is required (node + the repository's dependencies)"
# One prisma binary for the whole run, resolved from the repository, never from
# npx's cache: a newer major no longer has `db execute`, and a driver that
# silently changes CLI version between two steps is not a driver.
resolve_prisma() {
  local cand
  for cand in "$ROOT"/services/*/node_modules/.bin/prisma "$ROOT"/node_modules/.bin/prisma; do
    [ -x "$cand" ] && { printf '%s' "$cand"; return 0; }
  done
  for cand in "$ROOT"/node_modules/.pnpm/prisma@*/node_modules/prisma/build/index.js; do
    [ -f "$cand" ] && { printf 'node %s' "$cand"; return 0; }
  done
  return 1
}
PRISMA_BIN="$(resolve_prisma)" || die "no prisma CLI found in the repository; run 'pnpm install' at $ROOT first"
say "prisma:       $PRISMA_BIN" 

PASSED=0
BOOTSTRAPPED=0
FAILED=""
RECEIPT_LINES=""

for svc in $SELECTED; do
  schema="$ROOT/services/$svc/prisma/schema.prisma"
  [ -f "$schema" ] || { FAILED="$FAILED $svc(no-schema)"; say "  FAIL  $svc: no prisma/schema.prisma"; continue; }

  var="$(manifest_datasource_var "$svc")"
  if [ -z "$var" ]; then
    FAILED="$FAILED $svc(no-datasource-url)"
    say "  FAIL  $svc: schema has no url = env(\"VAR\") datasource"
    continue
  fi
  url="$(value_for "$var")"
  if [ -z "$url" ]; then
    FAILED="$FAILED $svc($var-unset)"
    say "  FAIL  $svc: $var is not set in the environment or in $ENV_FILE"
    continue
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    pending="$(cd "$ROOT/services/$svc" && env "$var=$url" $PRISMA_BIN migrate status --schema prisma/schema.prisma 2>&1 || true)"
    if printf '%s' "$pending" | grep -qiE 'not yet been applied|pending'; then
      say "  PLAN  $svc: has migrations to apply ($var)"
    elif printf '%s' "$pending" | grep -qi 'up to date'; then
      say "  PLAN  $svc: up to date ($var)"
    else
      say "  PLAN  $svc: could not read status ($var): $(printf '%s' "$pending" | head -1)"
    fi
    continue
  fi

  if [ "$DRY_RUN" -eq 0 ]; then
    # Captured rather than used as a bare statement: under `set -e` a function
    # returning 1 would abort the whole run instead of being interpreted.
    db_state=0
    db_is_empty "$schema" "$var" "$url" || db_state=$?
    case $db_state in
      0)
        if [ "$BOOTSTRAP" -eq 1 ]; then
          if bootstrap_empty_database "$svc" "$schema" "$var" "$url"; then
            PASSED=$((PASSED + 1))
            BOOTSTRAPPED=$((BOOTSTRAPPED + 1))
            say "  OK    $svc: bootstrapped from schema.prisma (history recorded, nothing to replay)"
            RECEIPT_LINES="$RECEIPT_LINES{\"service\":\"$svc\",\"result\":\"bootstrapped\"},"
          else
            FAILED="$FAILED $svc(bootstrap)"
            say "  FAIL  $svc: could not bootstrap an empty database"
            RECEIPT_LINES="$RECEIPT_LINES{\"service\":\"$svc\",\"result\":\"bootstrap-failed\"},"
          fi
          continue
        fi
        FAILED="$FAILED $svc(empty-db)"
        say "  FAIL  $svc: database is empty and --no-bootstrap was given; its migrations do not replay"
        continue
        ;;
      2)
        FAILED="$FAILED $svc(probe)"
        say "  FAIL  $svc: could not reach the database to check whether it is empty"
        continue
        ;;
    esac
  fi

  # Run from the service directory so Prisma resolves prisma/migrations next to
  # the schema it is given.
  out="$(cd "$ROOT/services/$svc" && env "$var=$url" $PRISMA_BIN migrate deploy --schema prisma/schema.prisma 2>&1)" && rc=0 || rc=$?

  if [ "$rc" -ne 0 ]; then
    FAILED="$FAILED $svc"
    say "  FAIL  $svc: migrate deploy exited $rc"
    printf '%s\n' "$out" | tail -n 8 | sed 's/^/          /'
    if printf '%s' "$out" | grep -q 'P3005'; then
      say "          this database has tables but no migration history: the baseline-cutover case."
      say "          See scripts/db/baseline-cutover.sh; the bootstrap path deliberately does not touch it."
    fi
    RECEIPT_LINES="$RECEIPT_LINES{\"service\":\"$svc\",\"result\":\"failed\",\"exit\":$rc},"
    continue
  fi

  # Deploy exiting 0 is not proof: ask Prisma whether anything is still pending.
  status_out="$(cd "$ROOT/services/$svc" && env "$var=$url" $PRISMA_BIN migrate status --schema prisma/schema.prisma 2>&1)" && src=0 || src=$?
  if [ "$src" -ne 0 ] || printf '%s' "$status_out" | grep -qiE 'not yet been applied|following migration'; then
    FAILED="$FAILED $svc(unverified)"
    say "  FAIL  $svc: deploy exited 0 but migrations are still pending"
    printf '%s\n' "$status_out" | tail -n 8 | sed 's/^/          /'
    RECEIPT_LINES="$RECEIPT_LINES{\"service\":\"$svc\",\"result\":\"pending-after-deploy\"},"
    continue
  fi

  applied="$(printf '%s' "$out" | grep -c 'Applying migration' || true)"
  PASSED=$((PASSED + 1))
  if [ "$applied" -gt 0 ]; then
    say "  OK    $svc: $applied migration(s) applied"
  else
    say "  OK    $svc: already up to date"
  fi
  RECEIPT_LINES="$RECEIPT_LINES{\"service\":\"$svc\",\"result\":\"ok\",\"applied\":$applied},"
done

if [ -n "$RECEIPT" ]; then
  mkdir -p "$(dirname "$RECEIPT")"
  {
    printf '{"generatedAt":"%s","repo":"%s","scope":"%s","dryRun":%s,"bootstrapped":%s,"services":[' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ROOT" "$SCOPE" "$( [ "$DRY_RUN" -eq 1 ] && echo true || echo false )" "$BOOTSTRAPPED"
    printf '%s' "$RECEIPT_LINES" | sed 's/,$//'
    printf ']}\n'
  } > "$RECEIPT"
  say ""
  say "receipt: $RECEIPT"
fi

say ""
if [ -n "$FAILED" ]; then
  say "FAILED:$FAILED"
  printf 'error: %s schema(s) did not migrate cleanly; this is not a successful run.\n' \
    "$(printf '%s' "$FAILED" | wc -w | tr -d ' ')" >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  say "dry run: nothing was changed."
  exit 0
fi

say "all $PASSED selected schema(s) ok: $((PASSED - BOOTSTRAPPED)) migrated and verified, $BOOTSTRAPPED bootstrapped from schema.prisma on an empty database."
if [ "$BOOTSTRAPPED" -gt 0 ]; then
  say ""
  say "note: a bootstrapped database has its schema from schema.prisma and every committed"
  say "      migration recorded as applied. It is not the same as a database that replayed"
  say "      its migrations; the receipt records which services were bootstrapped."
fi
