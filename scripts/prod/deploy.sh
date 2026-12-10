#!/usr/bin/env bash
# Nexus production deploy — one command, one host, no half-deploys.
#
#   sudo scripts/prod/deploy.sh --dry-run        # check everything, change nothing
#   sudo scripts/prod/deploy.sh                  # deploy, ask for confirmation
#   sudo scripts/prod/deploy.sh --yes            # deploy, non-interactive
#
# What a real run does, in this order, stopping at the first failure:
#
#   1. preflight      every read-only check (docker, disk, git, secrets, compose
#                     render, image availability, databases) — a failure here
#                     changes nothing at all
#   2. lock           refuses to run while another deploy/rollback is running
#   3. snapshot       pg_dump every database to /var/backups/nexus/snapshots and
#                     restore it into scratch to prove the dump is usable
#   4. migrate        prisma migrate deploy per service, inside the service image
#                     (no host Node); a failure stops here with the old version
#                     still serving
#   5. images         pull the release images (or build them on the host)
#   6. start          docker compose up -d --wait
#   7. health gate    every service healthy + the public edge answers 200
#   7b. tenant smoke  the product works in the shipped configuration, and that
#                     configuration has no database-level isolation — two claims,
#                     tested separately, neither standing in for the other
#   8. record         mark this release known-good so rollback has a target
#
# If 6 or 7 fails, the deploy rolls back to the last known-good release on its
# own and exits non-zero. It never force-pushes, never touches git, and never
# edits the repository.
#
# Flags:
#   --dry-run              run all checks and print the plan; change nothing
#   --yes                  skip the interactive confirmation
#   --tag <ref>            deploy this image tag (default: HEAD commit)
#   --images registry|build   pull prebuilt images (default) or build on this host
#   --skip-backup          skip the pre-deploy snapshot (recorded in the evidence)
#   --skip-migrations      skip migrations (only for a hotfix of an already-migrated release)
#   --no-rollback          do not roll back automatically on a failed start
#   --timeout <seconds>    how long to wait for health (default 600)
#   --env-file <path>      runtime dotenv (default /etc/nexus/prod.env)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

DRY_RUN=0
ASSUME_YES=0
TAG=""
IMAGES="registry"
SKIP_BACKUP=0
SKIP_MIGRATIONS=0
AUTO_ROLLBACK=1
TIMEOUT=600

usage() { sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --images) IMAGES="${2:-registry}"; shift 2 ;;
    --skip-backup) SKIP_BACKUP=1; shift ;;
    --skip-migrations) SKIP_MIGRATIONS=1; shift ;;
    --no-rollback) AUTO_ROLLBACK=0; shift ;;
    --timeout) TIMEOUT="${2:-600}"; shift 2 ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

case "$IMAGES" in registry|build) ;; *) die "--images must be 'registry' or 'build'" ;; esac

nexus_cd_repo
REPO_ROOT="$(pwd)"
DEPLOY_STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
DEPLOY_ID="deploy-$(date -u +%Y%m%dT%H%M%SZ)"
GIT_SHA="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
GIT_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
[ -n "$TAG" ] || TAG="$GIT_SHA"
assert_safe_tag "$TAG"

nexus_load_runtime_settings

STATE_FILE="${NEXUS_STATE_FILE:-$REPO_ROOT/.nexus-last-good}"
export NEXUS_STATE_FILE="$STATE_FILE"
SNAPSHOT_DIR="${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}"
EVIDENCE_DIR="$NEXUS_LOG_DIR"

# If a resolved Alertmanager config exists, mount it. The committed default is
# valid but routes alerts nowhere, so this is what makes alerting real.
if [ -z "${NEXUS_ALERTMANAGER_CONFIG:-}" ] && [ -f /etc/nexus/alertmanager.yml ]; then
  export NEXUS_ALERTMANAGER_CONFIG=/etc/nexus/alertmanager.yml
fi

# ─── plan ───────────────────────────────────────────────────────────────────
print_plan() {
  step "deploy plan"
  cat >&2 <<PLAN
  repository     $REPO_ROOT
  branch / head  $GIT_BRANCH / ${GIT_SHA:0:12}
  image tag      $TAG ($IMAGES)
  env file       $NEXUS_ENV_FILE
  target         $NEXUS_TARGET_KIND ($NEXUS_TARGET_DESCRIPTION)
  compose        ${NEXUS_TARGET_COMPOSE_FILES[*]} (profile: $NEXUS_COMPOSE_PROFILE)
  state file     $STATE_FILE
  evidence       $EVIDENCE_DIR/$DEPLOY_ID.json
  snapshot       $( [ "$SKIP_BACKUP" -eq 1 ] && echo 'SKIPPED (--skip-backup)' || echo "$SNAPSHOT_DIR/pg-pre-deploy-*" )
  migrations     $( [ "$SKIP_MIGRATIONS" -eq 1 ] && echo 'SKIPPED (--skip-migrations)' || echo 'prisma migrate deploy, per service' )
  auto rollback  $( [ "$AUTO_ROLLBACK" -eq 1 ] && echo 'yes, to the last known-good release' || echo 'NO (--no-rollback)' )
PLAN
}

# ─── preflight ──────────────────────────────────────────────────────────────
run_preflight() {
  step "preflight (read-only)"
  if ! bash "$HERE/preflight.sh" --tag "$TAG" --images "$IMAGES" --env-file "$NEXUS_ENV_FILE"; then
    printf '\n' >&2
    die "preflight failed. Nothing was changed on this host." 
  fi
}

# ─── rollback ───────────────────────────────────────────────────────────────
rollback_to_known_good() {
  local reason="$1"
  if [ "$AUTO_ROLLBACK" -ne 1 ]; then
    fail "not rolling back automatically (--no-rollback). The stack is on the new release and unhealthy."
    return 1
  fi
  step "rolling back ($reason)"
  if [ ! -f "$STATE_FILE" ]; then
    fail "there is no known-good release recorded yet ($STATE_FILE), so there is nothing to roll back to."
    fail "This was the first deploy of this stack. Recovery options, in order:"
    fail "  1. fix the cause and re-run: scripts/prod/deploy.sh --tag $TAG"
    fail "  2. stop the stack:    docker compose ${NEXUS_TARGET_COMPOSE_FILES[*]} --env-file $NEXUS_ENV_FILE down"
    if [ "$SKIP_BACKUP" -eq 0 ]; then
      fail "  3. restore the database from the pre-deploy snapshot:"
      fail "     scripts/db/pg-restore-drill.sh --dir $LAST_SNAPSHOT   # verifies it first"
    fi
    return 1
  fi
  NEXUS_DIR="$REPO_ROOT" NEXUS_ENV_FILE="$NEXUS_ENV_FILE" sh "$REPO_ROOT/scripts/rollback.sh" \
    || { fail "automatic rollback FAILED — the stack needs a human now. See: docker compose ps / logs"; return 1; }
  ok "rolled back to the release recorded in $STATE_FILE"
  return 0
}

# ─── failure handling ───────────────────────────────────────────────────────
on_failure() {
  local stage="$1"
  step "DEPLOY FAILED at: $stage"
  fail "deploy id: $DEPLOY_ID"
  fail "image tag: $TAG (previous release remains recorded in $STATE_FILE)"
  if [ -n "${LAST_SNAPSHOT:-}" ]; then fail "database snapshot from before this deploy: $LAST_SNAPSHOT"; fi
  write_evidence "failed" "$stage"
  exit 1
}

write_evidence() {
  local status="$1" stage="$2"
  mkdir -p "$EVIDENCE_DIR" 2>/dev/null || { warn "cannot write evidence to $EVIDENCE_DIR"; return 0; }
  local images_json='[]'
  images_json="$(nexus_compose config --images 2>/dev/null | sort -u | jq -R . | jq -s . 2>/dev/null || echo '[]')"
  jq -n \
    --arg id "$DEPLOY_ID" \
    --arg status "$status" \
    --arg stage "$stage" \
    --arg tag "$TAG" \
    --arg sha "$GIT_SHA" \
    --arg branch "$GIT_BRANCH" \
    --arg images_mode "$IMAGES" \
    --arg env_file "$NEXUS_ENV_FILE" \
    --arg started "$DEPLOY_STARTED" \
    --arg ended "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg host "$(hostname 2>/dev/null || echo unknown)" \
    --arg operator "$(id -un 2>/dev/null || echo unknown)" \
    --arg snapshot "${LAST_SNAPSHOT:-}" \
    --argjson images "$images_json" \
    '{deploy_id:$id,status:$status,failed_stage:(if $stage=="" then null else $stage end),image_tag:$tag,git_sha:$sha,git_branch:$branch,images_mode:$images_mode,env_file:$env_file,host:$host,operator:$operator,started_at_utc:$started,ended_at_utc:$ended,pre_deploy_snapshot:(if $snapshot=="" then null else $snapshot end),images:$images}' \
    > "$EVIDENCE_DIR/$DEPLOY_ID.json" 2>/dev/null \
    || warn "could not write $EVIDENCE_DIR/$DEPLOY_ID.json"
}

# ─── dry run ────────────────────────────────────────────────────────────────
print_plan
if [ "$DRY_RUN" -eq 1 ]; then
  run_preflight
  step "dry run complete — nothing was changed"
  printf '  A real run would now: snapshot, migrate, %s, start, health-gate, record.\n' \
    "$( [ "$IMAGES" = build ] && echo 'build images' || echo 'pull images' )" >&2
  exit 0
fi

# ─── real run ───────────────────────────────────────────────────────────────
require_cmd docker "install Docker Engine"
require_cmd jq "install jq"
nexus_lock
run_preflight

if [ "$ASSUME_YES" -ne 1 ]; then
  if [ ! -t 0 ]; then
    die "refusing to deploy without confirmation on a non-interactive stdin. Pass --yes to confirm."
  fi
  printf '\nType "deploy" to apply image tag %s to this host: ' "$TAG" >&2
  read -r answer
  [ "$answer" = "deploy" ] || die "aborted by operator; nothing was changed"
fi

# ── 3. snapshot ─────────────────────────────────────────────────────────────
if [ "$SKIP_BACKUP" -eq 1 ]; then
  warn "skipping the pre-deploy database snapshot (--skip-backup); this deploy has no rollback point for data"
else
  step "pre-deploy database snapshot"
  # Postgres has to be up for the snapshot and the migrations.
  INFRA=""
  for s in $NEXUS_TARGET_DATASTORE_SERVICES; do
    nexus_compose config --services 2>/dev/null | grep -qx "$s" && INFRA="$INFRA $s"
  done
  if ! nexus_compose up -d --wait --wait-timeout 180 $INFRA >/dev/null 2>&1; then
    on_failure "start datastores for snapshot"
  fi
  if ! out="$(PG_MODE="$NEXUS_TARGET_BACKUP_MODE" bash "$REPO_ROOT/scripts/db/pg-backup.sh" --label pre-deploy --out "$SNAPSHOT_DIR" 2>&1)"; then
    printf '%s\n' "$out" | tail -n 20 >&2
    on_failure "pre-deploy database snapshot"
  fi
  LAST_SNAPSHOT="$(printf '%s\n' "$out" | sed -n 's/^  artifact: //p' | tail -n1)"
  [ -n "$LAST_SNAPSHOT" ] || LAST_SNAPSHOT="$(ls -1dt "$SNAPSHOT_DIR"/pg-pre-deploy-* 2>/dev/null | head -n1)"
  ok "snapshot verified: ${LAST_SNAPSHOT:-<unknown>}"
fi

# ── 4. migrations ───────────────────────────────────────────────────────────
if [ "$SKIP_MIGRATIONS" -eq 1 ]; then
  warn "skipping migrations (--skip-migrations)"
else
  step "database migrations"
  if ! IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA" bash "$REPO_ROOT/scripts/prod/migrate.sh" --create-missing-dbs --env-file "$NEXUS_ENV_FILE"; then
    on_failure "database migrations"
  fi
fi

# ── 4a. tenant isolation posture ────────────────────────────────────────────
# The first deploy ships WITHOUT tenant row-level security, deliberately and on
# the record. The policies in scripts/db/apply-rls.sh are correct, but nothing in
# the application sets app.current_tenant_id yet, and ENABLE ROW LEVEL SECURITY
# alone already binds a non-owner role: with the policies installed and no tenant
# set, connected as nexus_app, SELECT returns 0 rows and INSERT raises "new row
# violates row-level security policy". Installing them today makes the product
# unusable. So this deploy runs as the owner role, which is a SUPERUSER, and
# tenant isolation rests on application code alone. The tenant smoke test at 7b
# states both facts separately instead of letting one imply the other.
#
# NEXUS_APPLY_RLS=1 installs the policies anyway, for the day the tenant context
# lands. Until then it is a switch that breaks the product.
step "tenant isolation posture"
if [ "${NEXUS_APPLY_RLS:-0}" != "1" ]; then
  warn "row-level security: NOT INSTALLED on this deploy (NEXUS_APPLY_RLS is not 1)."
  warn "  the application does not set app.current_tenant_id yet, so the policies would deny"
  warn "  every read and reject every write. Services therefore connect as the owner role,"
  warn "  which is a SUPERUSER: there is NO database-level tenant isolation on this release,"
  warn "  and isolation rests on application code alone. The tenant smoke test records that."
else
# Order is not negotiable: migrations (as the owner) create or change tables,
# then the security slice installs the tenant policies and the non-owner
# nexus_app role and verifies the catalog, and only then does the app start.
# The services connect as nexus_app, which owns no tables and has no BYPASSRLS,
# so the policies actually apply to them. Starting the app before this step
# serves traffic with tenant isolation switched off.
step "row-level security and the application role"
RLS_SCRIPT="$REPO_ROOT/scripts/db/apply-rls.sh"
if [ ! -f "$RLS_SCRIPT" ]; then
  if [ "${NEXUS_ALLOW_MISSING_RLS:-0}" = "1" ]; then
    warn "scripts/db/apply-rls.sh is missing and NEXUS_ALLOW_MISSING_RLS=1."
    warn "Tenant isolation is NOT installed on this deploy; use this only on a throwaway host."
  else
    fail "scripts/db/apply-rls.sh is missing from the working tree, so tenant isolation would not be installed."
    fail "The deploy stops here rather than serving traffic with every tenant policy decorative."
    fail "Land the security slice, or set NEXUS_ALLOW_MISSING_RLS=1 on a throwaway host only."
    on_failure "row-level security"
  fi
else
  command -v psql >/dev/null 2>&1 || {
    fail "psql is not on this host and scripts/db/apply-rls.sh needs it to apply policies."
    fail "Install it with scripts/prod/provision.sh --apply (postgresql-client) and re-run."
    on_failure "row-level security"
  }
  APP_PW="$(dotenv_value POSTGRES_APP_PASSWORD "$NEXUS_ENV_FILE")"
  if is_placeholder "$APP_PW"; then
    fail "POSTGRES_APP_PASSWORD is not set in $NEXUS_ENV_FILE, so nexus_app would have no usable password."
    on_failure "row-level security"
  fi
  RLS_ARGS=""
  RLS_COUNT=0
  while IFS= read -r url; do
    [ -n "$url" ] || continue
    RLS_ARGS="$RLS_ARGS --database $url"
    RLS_COUNT=$((RLS_COUNT + 1))
  done <<EOF
$(nexus_owner_db_urls)
EOF
  [ "$RLS_COUNT" -gt 0 ] || { fail "could not derive any database URL from the compose config"; on_failure "row-level security"; }
  ENFORCE_ARGS=""
  if [ "${NEXUS_RLS_ENFORCE:-0}" = "1" ]; then
    ENFORCE_ARGS="--enforce"
  else
    warn "policies are installed but not FORCE'd; set NEXUS_RLS_ENFORCE=1 once every tenant route sets app.current_tenant_id"
  fi
  # The role password comes from the same secret the services use, so the role
  # and the DATABASE_URLs can never disagree.
  if ! NEXUS_APP_DB_PASSWORD="$APP_PW" bash "$RLS_SCRIPT" $ENFORCE_ARGS $RLS_ARGS; then
    on_failure "row-level security policies"
  fi
  ok "tenant policies and nexus_app applied to $RLS_COUNT database(s)"
fi
fi

# ── 4b. alert routing ───────────────────────────────────────────────────────
step "alert routing configuration"
if bash "$HERE/render-alertmanager.sh" --env-file "$NEXUS_ENV_FILE" >/dev/null 2>&1; then
  export NEXUS_ALERTMANAGER_CONFIG=/etc/nexus/alertmanager.yml
  ok "alert routing rendered to $NEXUS_ALERTMANAGER_CONFIG"
else
  warn "could not render alert routing (ALERT_WEBHOOK_URL unset or envsubst missing);"
  warn "Alertmanager will start on the committed default that delivers nowhere."
  warn "Set ALERT_WEBHOOK_URL in $NEXUS_ENV_FILE and run scripts/prod/render-alertmanager.sh."
fi

# ── 5. images ───────────────────────────────────────────────────────────────
step "release images ($IMAGES, tag $TAG)"
export IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA" BUILT_AT="$DEPLOY_STARTED"
if [ "$IMAGES" = "build" ]; then
  if ! nexus_compose build 2>&1 | tail -n 20; then
    on_failure "image build"
  fi
  ok "images built on this host"
else
  if ! nexus_compose pull --quiet 2>&1 | tail -n 20; then
    on_failure "image pull"
  fi
  ok "images pulled"
fi

# ── 6. start ────────────────────────────────────────────────────────────────
step "starting the stack"
if ! nexus_compose up -d --wait --wait-timeout "$TIMEOUT" --remove-orphans 2>&1 | tail -n 40; then
  fail "docker compose up did not reach a healthy state"
  rollback_to_known_good "failed start" || true
  on_failure "start"
fi

# ── 7. health gate ──────────────────────────────────────────────────────────
step "health gate"
if ! bash "$HERE/health-gate.sh" --timeout "$TIMEOUT" --env-file "$NEXUS_ENV_FILE"; then
  rollback_to_known_good "failed health gate" || true
  on_failure "health gate"
fi

# ── 7b. tenant smoke test ───────────────────────────────────────────────────
# Two claims, tested separately: that the product works in the configuration this
# deploy ships (owner role, no row-level security), and that this same
# configuration has no database-level isolation. A smoke test that proves only
# the first passes just as happily on a system with no isolation at all.
step "tenant smoke test (two separate claims)"
if ! bash "$HERE/tenant-smoke.sh" --env-file "$NEXUS_ENV_FILE"; then
  rollback_to_known_good "failed tenant smoke test" || true
  on_failure "tenant smoke test"
fi

# ── 8. record ───────────────────────────────────────────────────────────────
step "recording the release as known-good"
if ! IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA" BUILT_AT="$DEPLOY_STARTED" \
     NEXUS_DIR="$REPO_ROOT" NEXUS_STATE_FILE="$STATE_FILE" \
     REGISTRY="$(dotenv_value REGISTRY "$NEXUS_ENV_FILE" || true)" \
     GHCR_OWNER="$(dotenv_value GHCR_OWNER "$NEXUS_ENV_FILE" || true)" \
     sh "$REPO_ROOT/scripts/rollback.sh" record; then
  warn "the deploy is healthy but recording the known-good release failed; rollback will not have this target"
fi

write_evidence "success" ""

step "deploy complete"
DOMAIN_VALUE="$(dotenv_value DOMAIN "$NEXUS_ENV_FILE")"
cat >&2 <<SUMMARY
  release      $TAG (${GIT_SHA:0:12} on $GIT_BRANCH)
  url          $( [ -n "$DOMAIN_VALUE" ] && echo "https://$DOMAIN_VALUE" || echo 'http://127.0.0.1:3100' )
  evidence     $EVIDENCE_DIR/$DEPLOY_ID.json
  snapshot     ${LAST_SNAPSHOT:-none}
  rollback     sudo scripts/rollback.sh
  next         scripts/prod/rollback-drill.sh   # proves the rollback target still pulls
SUMMARY
