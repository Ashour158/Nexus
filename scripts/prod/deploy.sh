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
#   4a. posture       install the tenant-isolation posture NEXUS_RLS_POSTURE names
#                     (off, role-only, policies, enforced), then reconcile the
#                     installed catalog against it and stop on any difference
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
# shellcheck source=scripts/prod/fail-step.sh
. "$HERE/fail-step.sh"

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
# Defaulted here because the posture gate reads it whether or not the posture
# step assigned it: with posture off it never did, and `set -u` ended the deploy
# on an unbound variable instead of letting the gate say the posture is wrong.
# The pre-deploy snapshot's artifact path, empty until the snapshot step finds
# one. It is read by the failure path, which can run before that step ever
# assigned it: a first deploy that found nothing to snapshot, then failed later,
# used to die here on `set -u` - inside the handler, so the recovery advice was
# cut off mid-sentence and the evidence record was never written. A variable the
# failure path reads must exist before the first thing that can fail.
LAST_SNAPSHOT=""
SWEEPER_PW="${SWEEPER_PW:-}"
GIT_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
[ -n "$TAG" ] || TAG="$GIT_SHA"
assert_safe_tag "$TAG"
# Everything a child script needs to compose the same stack has to be in the
# environment before any child runs, not only in this shell. pg-backup.sh sources
# lib.sh, which defaults NEXUS_ENV_FILE to /etc/nexus/prod.env: set here and not
# exported, it composed against a dotenv this deploy was not using and failed with
# "cannot connect to Postgres" while the deploy's own probe connected to the same
# container. That is the third instance tonight of a caller setting a variable and a
# child reading a default (IMAGE_TAG was the first). Found by the deploy drill.
export NEXUS_ENV_FILE
export NEXUS_COMPOSE_PROFILE
NEXUS_TARGET_COMPOSE_FILES_STR="${NEXUS_TARGET_COMPOSE_FILES[*]:-}"
replica_count="$(crm_replica_count)" || die "Invalid CRM replica configuration"
if [[ "$replica_count" == 3 ]]; then NEXUS_TARGET_COMPOSE_FILES_STR+=" -f docker-compose.crm-scale.yml"; fi
export NEXUS_TARGET_COMPOSE_FILES_STR
# The tag has to be in the environment from here, not only before the images step.
# Preflight resolves the image list from the rendered compose file, and with
# IMAGE_TAG unset compose falls back to its own default literal
# 'release-tag-required', so every real invocation failed its image check with a tag
# nobody chose. The cold start gate never saw it because the gate exports IMAGE_TAG
# in its own environment: it was testing a variable it had supplied rather than the
# one a deploy supplies. Found by the deploy drill on 2026-12-14, first run.
export IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA"

nexus_load_runtime_settings

STATE_FILE="${NEXUS_STATE_FILE:-$REPO_ROOT/.nexus-last-good}"
export NEXUS_STATE_FILE="$STATE_FILE"
SNAPSHOT_DIR="$(dotenv_value PG_SNAPSHOT_DIR "$NEXUS_ENV_FILE" 2>/dev/null || true)"
SNAPSHOT_DIR="${SNAPSHOT_DIR:-${PG_SNAPSHOT_DIR:-/var/backups/nexus/snapshots}}"
EVIDENCE_DIR="$NEXUS_LOG_DIR"

# If a resolved Alertmanager config exists, mount it. The committed default is
# valid but routes alerts nowhere, so this is what makes alerting real.
if [ -z "${NEXUS_ALERTMANAGER_CONFIG:-}" ] && [ -f /etc/nexus/alertmanager.yml ]; then
  export NEXUS_ALERTMANAGER_CONFIG=/etc/nexus/alertmanager.yml
fi

# ─── per-database posture ───────────────────────────────────────────────────
# One posture for the whole fleet was the only thing this deploy could express,
# so a database that was safe to enforce could not be enforced without
# enforcing every other one with it. The posture file adds the missing
# dimension: "<posture> <database name>" per line, and any database it does not
# name keeps NEXUS_RLS_POSTURE. scripts/db/posture.sh decides, once, so the
# apply step and the gate cannot disagree about what a database was told.
NEXUS_RLS_POSTURE_FILE="${NEXUS_RLS_POSTURE_FILE:-/etc/nexus/rls-posture.conf}"
RLS_FILE_ARGS=()
if [ -f "$NEXUS_RLS_POSTURE_FILE" ]; then
  # shellcheck source=scripts/db/posture.sh
  . "$REPO_ROOT/scripts/db/posture.sh"
  if ! posture_load_file "$NEXUS_RLS_POSTURE_FILE"; then
    printf 'ERROR: %s is not readable as a posture file. Nothing was changed.\n' \
      "$NEXUS_RLS_POSTURE_FILE" >&2
    exit 1
  fi
  RLS_FILE_ARGS=(--posture-file "$NEXUS_RLS_POSTURE_FILE")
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
  compose        $NEXUS_TARGET_COMPOSE_FILES_STR (profile: $NEXUS_COMPOSE_PROFILE)
  state file     $STATE_FILE
  evidence       $EVIDENCE_DIR/$DEPLOY_ID.json
  snapshot       $( [ "$SKIP_BACKUP" -eq 1 ] && echo 'SKIPPED (--skip-backup)' || echo "$SNAPSHOT_DIR/pg-pre-deploy-*" )
  migrations     $( [ "$SKIP_MIGRATIONS" -eq 1 ] && echo 'SKIPPED (--skip-migrations)' || echo 'prisma migrate deploy, per service' )
  rls posture    $POSTURE (NEXUS_RLS_POSTURE from the runtime dotenv, environment as fallback; the catalog is reconciled against it before anything starts)
  rls per-db     $( if [ "${#RLS_FILE_ARGS[@]}" -gt 0 ]; then echo "$NEXUS_RLS_POSTURE_FILE (its entries override the posture above)"; else echo 'no posture file; one posture for every database'; fi )
  auto rollback  $( [ "$AUTO_ROLLBACK" -eq 1 ] && echo 'yes, to the last known-good release' || echo 'NO (--no-rollback)' )
PLAN
}

# ─── preflight ──────────────────────────────────────────────────────────────
run_preflight() {
  step "preflight (read-only)"

  # The sweeper's credential is checked here, before anything is touched. A
  # missing-credential guard is worth having only if hitting it costs nothing:
  # checked from the posture step it would fire after the pre-deploy snapshot,
  # the infra bring-up and the migrations, so a deploy that could never have
  # finished had already moved the database forward a release.
  local sweeper_pw
  sweeper_pw="$(dotenv_value POSTGRES_SWEEPER_PASSWORD "$NEXUS_ENV_FILE")"
  if is_placeholder "$sweeper_pw"; then
    fail "POSTGRES_SWEEPER_PASSWORD is not set in $NEXUS_ENV_FILE, so the cross-tenant sweeps cannot authenticate."
    fail "billing's renewal poller, blueprint's SLA poller, comm's two pollers, approval's escalation worker and cadence's step runner all catch the failure and only log it, so the stack would report healthy with all of them switched off."
    die "nothing was changed on this host. Add POSTGRES_SWEEPER_USER=nexus_sweeper and a generated POSTGRES_SWEEPER_PASSWORD to $NEXUS_ENV_FILE and re-run."
  fi

  if ! bash "$HERE/preflight.sh" --tag "$TAG" --images "$IMAGES" --env-file "$NEXUS_ENV_FILE"; then
    printf '\n' >&2
    die "preflight failed. Nothing was changed on this host." 
  fi
}

# ─── rollback ───────────────────────────────────────────────────────────────
# >>> failure path (extracted and exercised by scripts/prod/__tests__/deploy-failure-path.test.sh)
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
    fail "  2. stop the stack:    docker compose $NEXUS_TARGET_COMPOSE_FILES_STR --env-file $NEXUS_ENV_FILE down"
    if [ "$SKIP_BACKUP" -eq 0 ]; then
      if [ -n "$LAST_SNAPSHOT" ]; then
        fail "  3. restore the database from the pre-deploy snapshot:"
        fail "     scripts/db/pg-restore-drill.sh --dir $LAST_SNAPSHOT   # verifies it first"
      else
        # The snapshot step can legitimately have recorded nothing: this deploy
        # found no completed release and no live rows, so there was nothing to
        # snapshot. Telling an operator to restore from it would send them to a
        # directory that does not exist, at the moment they are least able to
        # check.
        fail "  3. there is no pre-deploy snapshot to restore: the snapshot step found nothing to snapshot on this host"
        fail "     (no completed release recorded and every service database empty), so no data was replaced"
      fi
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

# The snapshot outcome, parsed once, from the record the snapshot step itself wrote.
# write_evidence() puts it in the evidence JSON and the record step hands the same
# values to rollback.sh, so the release line an operator reads at three in the
# morning cannot disagree with the record beside it. It used to be derived twice:
# the JSON from SNAPSHOT_RECORD, and the release line from SKIP_BACKUP, which
# defaulted to "taken" and made a first deploy that skipped the snapshot claim one.
snapshot_outcome() {
  case "${SNAPSHOT_RECORD:-}" in
    taken:*)   SNAPSHOT_STATUS=taken;       SNAPSHOT_REASON="";                                     SNAPSHOT_ARTIFACT="${SNAPSHOT_RECORD#taken: }" ;;
    skipped:*) SNAPSHOT_STATUS=skipped;     SNAPSHOT_REASON="${SNAPSHOT_RECORD#skipped: }";         SNAPSHOT_ARTIFACT="" ;;
    failed:*)  SNAPSHOT_STATUS=failed;      SNAPSHOT_REASON="${SNAPSHOT_RECORD#failed: }";          SNAPSHOT_ARTIFACT="" ;;
    "")        SNAPSHOT_STATUS=not_reached; SNAPSHOT_REASON="the snapshot step was never entered";  SNAPSHOT_ARTIFACT="" ;;
    *)         SNAPSHOT_STATUS=unknown;     SNAPSHOT_REASON="$SNAPSHOT_RECORD";                     SNAPSHOT_ARTIFACT="" ;;
  esac
}

write_evidence() {
  local status="$1" stage="$2"
  # Returns non-zero when the record could not be written. The failure path calls
  # this and then exits 1 regardless, so a broken evidence write can never mask a
  # failed deploy; the success path checks the return, because a deploy that says
  # "complete" with no record on disk is how a later reader comes to believe a
  # record exists.
  mkdir -p "$EVIDENCE_DIR" 2>/dev/null || {
    fail "cannot create evidence directory $EVIDENCE_DIR - this deploy will not be recorded"
    return 1
  }
  local images_json='[]'
  # The `|| echo '[]'` that used to sit here appended to output the pipeline had
  # already produced, so a failing compose left this as "[]\n[]" - not JSON. The
  # record was then never written, and nothing said so. Validate the value instead.
  images_json="$(nexus_compose config --images 2>/dev/null | sort -u | jq -R . 2>/dev/null | jq -s . 2>/dev/null)"
  printf '%s' "$images_json" | jq -e 'type == "array"' >/dev/null 2>&1 || images_json='[]'

  local snapshot_json
  snapshot_outcome
  snapshot_json="$(jq -n --arg s "$SNAPSHOT_STATUS" --arg r "$SNAPSHOT_REASON" --arg a "$SNAPSHOT_ARTIFACT" \
    '{status:$s, reason:$r, artifact:$a}')"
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
    --argjson snapshot "$snapshot_json" \
    --argjson images "$images_json" \
    --argjson skip_backup "$( [ "${SKIP_BACKUP:-0}" -eq 1 ] && echo true || echo false )" \
    --argjson skip_migrations "$( [ "${SKIP_MIGRATIONS:-0}" -eq 1 ] && echo true || echo false )" \
    '{deploy_id:$id,status:$status,failed_stage:(if $stage=="" then null else $stage end),image_tag:$tag,git_sha:$sha,git_branch:$branch,images_mode:$images_mode,env_file:$env_file,host:$host,operator:$operator,started_at_utc:$started,ended_at_utc:$ended,pre_deploy_snapshot:$snapshot,skip_backup:$skip_backup,skip_migrations:$skip_migrations,images:$images}' \
    > "$EVIDENCE_DIR/$DEPLOY_ID.json" 2>/dev/null \
    || { fail "could not write $EVIDENCE_DIR/$DEPLOY_ID.json - this deploy will not be recorded"; return 1; }
  ok "evidence written to $EVIDENCE_DIR/$DEPLOY_ID.json"
  return 0
}
# <<< failure path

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
# >>> pre-deploy snapshot (extracted and exercised by scripts/prod/__tests__/pre-deploy-snapshot.test.sh)
# A first deploy on a fresh host has no prior database: this deploy's own
# migrations are what fill the cluster. That is not a failure, and until now it was
# indistinguishable from one - the drill's first run on an empty host stopped here
# with "cannot connect to Postgres", which meant a new host could not be deployed
# without --skip-backup. That flag is for an operator who has decided to have no
# rollback point, not for every first deploy.
#
# Three outcomes, three behaviours, and none of them is "carry on regardless":
#   no prior database on this host   first deploy: recorded, and the deploy continues
#   cluster present, unreachable     stop: that is a real failure
#   state cannot be read             stop: ambiguity is not permission
SNAPSHOT_RECORD=""
if [ "$SKIP_BACKUP" -eq 1 ]; then
  warn "skipping the pre-deploy database snapshot (--skip-backup); this deploy has no rollback point for data"
  SNAPSHOT_RECORD="skipped: --skip-backup, this deploy has no rollback point for data"
else
  step "pre-deploy database snapshot"
  # Whether a cluster was already here before this deploy starts its datastores is
  # the fact that separates "nothing to snapshot" from "cannot reach what is there".
  if ! PRE_CONTAINER="$(nexus_compose ps -a -q postgres 2>/dev/null)"; then
    fail "cannot read whether a postgres container exists, so whether there is anything to snapshot is unknown"
    SNAPSHOT_RECORD="failed: could not read whether a postgres container exists"
    on_failure "pre-deploy database snapshot"
  fi
  # Postgres has to be up for the snapshot and the migrations.
  INFRA=""
  for s in $NEXUS_TARGET_DATASTORE_SERVICES; do
    svc_list="$(nexus_compose config --services 2>/dev/null)"
    grep -qx -- "$s" <<< "$svc_list" && INFRA="$INFRA $s"
  done
  if ! nexus_compose up -d --wait --wait-timeout 180 $INFRA >/dev/null 2>&1; then
    SNAPSHOT_RECORD="failed: the datastores for the snapshot did not start"
    on_failure "start datastores for snapshot"
  fi
  # A cluster that did not exist before needs a moment before it accepts
  # connections; one that was already here and cannot be reached is a failure.
  probe_attempts=1
  [ -z "$PRE_CONTAINER" ] && probe_attempts=30
  connected=0
  attempt=0
  while [ "$attempt" -lt "$probe_attempts" ]; do
    if nexus_compose exec -T postgres psql -U nexus -d postgres -tAc 'select 1' >/dev/null 2>&1; then
      connected=1
      break
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -lt "$probe_attempts" ] && sleep 2
  done
  if [ "$connected" -eq 1 ]; then
    # Diagnostic, and deliberately only that: what the probe connected to, and what
    # it saw. If this and pg-backup disagree about the same host, this line is the
    # disagreement. It decides nothing.
    ok "probe: connected to the 'postgres' service in $( [ -n "$PRE_CONTAINER" ] && echo 'a container that was already here' || echo 'a container this deploy just created' ), database 'postgres'"
  fi
  if [ "$connected" -ne 1 ]; then
    if [ -n "$PRE_CONTAINER" ]; then
      fail "the postgres container was already on this host but psql cannot reach it, so the pre-deploy state cannot be snapshotted"
    else
      fail "the new postgres container did not accept connections within $((probe_attempts * 2))s, so this deploy cannot tell an empty cluster from a broken one"
    fi
    SNAPSHOT_RECORD="failed: postgres did not accept a connection, so there was nothing to snapshot and no way to tell why"
    on_failure "pre-deploy database snapshot"
  fi
  db_list="$(nexus_compose exec -T postgres psql -U nexus -d postgres -tAc \
    "select datname from pg_database where not datistemplate and datallowconn and datname not like 'nexus_verify_%' and datname not like 'nexus_drill_%' and datname <> 'postgres' order by 1" 2>/dev/null | tr -d '\r')"
  db_count="$(printf '%s\n' "$db_list" | grep -c . || true)"
  ok "probe: the database list came back as '${db_count:-0}' database(s)"
  case "$db_count" in
    ''|*[!0-9]*)
      fail "connected to postgres but could not read the database list, so there is no telling whether there is anything to snapshot"
      SNAPSHOT_RECORD="failed: connected to postgres but could not read the database list"
      on_failure "pre-deploy database snapshot"
      ;;
  esac

  # Is there provably nothing to lose? The question is not "is this a first deploy",
  # it is "is there anything a snapshot would preserve", and one signal alone cannot
  # answer it. A completed-deploy marker alone is unsafe: a host deployed by hand has
  # data and no marker, and skipping would abandon the only copy. Row counts alone are
  # unsafe: pg_stat_user_tables can read zero on a used host before the statistics
  # catch up, and skipping there would abandon real data. Two independent signals that
  # agree is a fact. A count that cannot be read is not a zero.
  completed_deploy=0
  [ -s "$STATE_FILE" ] && completed_deploy=1
  live_rows=0
  rows_unreadable=0
  while IFS= read -r db; do
    [ -n "$db" ] || continue
    n="$(nexus_compose exec -T postgres psql -U nexus -d "$db" -tAc \
      'select coalesce(sum(n_live_tup), 0) from pg_stat_user_tables' 2>/dev/null | tr -d '[:space:]')"
    case "$n" in
      ''|*[!0-9]*) rows_unreadable=1; break ;;
    esac
    live_rows=$((live_rows + n))
  done <<< "$db_list"
  ok "probe: completed-deploy record ${completed_deploy}, live tuples across ${db_count} database(s) ${live_rows}$( [ "$rows_unreadable" -eq 1 ] && echo ' (a count could not be read)' )"

  if [ "$completed_deploy" -eq 0 ] && [ "$rows_unreadable" -eq 0 ] && [ "$live_rows" -eq 0 ]; then
    ok "nothing to snapshot: no completed deploy on this host and every service database is empty"
    SNAPSHOT_RECORD="skipped: nothing to snapshot: no completed deploy on this host and every service database is empty"
  else
      # The two environments that have to agree, printed before the call. deploy.sh
      # exports these before any child runs, so this line should read the same file it
      # was given; if it ever does not, the export above has been moved or dropped.
      ok "probe: deploy.sh resolves NEXUS_ENV_FILE=${NEXUS_ENV_FILE:-<unset>}, NEXUS_COMPOSE_PROFILE=${NEXUS_COMPOSE_PROFILE:-<unset>}, compose files: $NEXUS_TARGET_COMPOSE_FILES_STR"
      # What the child actually inherits. It read "not exported" on 2026-12-14, and
      # pg-backup then composed against /etc/nexus/prod.env and could not connect while
      # this deploy's own probe could. If it ever reads that again, the export at the
      # top of this script has been moved or dropped.
      ok "probe: pg-backup inherits NEXUS_ENV_FILE=$(printenv NEXUS_ENV_FILE 2>/dev/null || echo '<not exported; lib.sh will default to /etc/nexus/prod.env>')"
      if ! out="$(PG_MODE="$NEXUS_TARGET_BACKUP_MODE" bash "$REPO_ROOT/scripts/db/pg-backup.sh" --label pre-deploy --out "$SNAPSHOT_DIR" 2>&1)"; then
        printf '%s\n' "$out" | tail -n 40 >&2
        warn "pg-backup's own output is printed above in full up to 40 lines; its exit was non-zero"
        # The connection string pg-backup would use, password redacted, so a reader can
        # see which database and host it aimed at without a secret in the log.
        printf '  pg-backup target: %s\n' "$(printf '%s' "${NEXUS_ENV_FILE:-<unset>}" | sed -E 's#(password|PASSWORD)=[^&[:space:]]+#\1=***#g')" >&2
        SNAPSHOT_RECORD="failed: pg-backup exited non-zero (see the lines above)"
        on_failure "pre-deploy database snapshot"
      fi
      LAST_SNAPSHOT="$(printf '%s\n' "$out" | sed -n 's/^  artifact: //p' | tail -n1)"
      [ -n "$LAST_SNAPSHOT" ] || LAST_SNAPSHOT="$(ls -1dt "$SNAPSHOT_DIR"/pg-pre-deploy-* 2>/dev/null | head -n1)"
      ok "snapshot verified: ${LAST_SNAPSHOT:-<unknown>}"
      SNAPSHOT_RECORD="taken: ${LAST_SNAPSHOT:-<unknown>}"
  fi
fi
# <<< pre-deploy snapshot


# ── 4. migrations ───────────────────────────────────────────────────────────
if [ "$SKIP_MIGRATIONS" -eq 1 ]; then
  warn "skipping migrations (--skip-migrations)"
else
  step "database migrations"
  if ! IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA" bash "$REPO_ROOT/scripts/prod/migrate.sh" --create-missing-dbs --env-file "$NEXUS_ENV_FILE"; then
    on_failure "database migrations"
  fi
fi

# Validate all active plans before cutting traffic over to metered services.
. "$HERE/metering-preflight.sh"
step "tenant plan and usage inventory"
fail_step "tenant plan and usage inventory" metering_preflight

# ── 4a. tenant isolation posture ────────────────────────────────────────────
# The posture is an explicit input, not something inferred from which script
# happened to run. scripts/prod/verify-rls-posture.sh then reconciles the
# installed catalog against it and fails the deploy on any difference.
#
#   off        install nothing. This does NOT create the application role, and
#              every service connects as nexus_app, so the posture gate below
#              stops the deploy. That is the honest outcome: a deploy that
#              installs no role cannot serve.
#   role-only  create nexus_app and grant it; apply no policies. The product
#              works, and database-level isolation exists only where a service
#              migration enables it (ticket-service). See the per-service table
#              in docs/runbooks/PRODUCTION_DEPLOY.md.
#   policies   install the tenant policies as well. ENABLE ROW LEVEL SECURITY
#              alone binds a non-owner role, and the services connect as
#              nexus_app, so this is correct only once every route that reads a
#              tenant table binds app.current_tenant_id in its transaction.
#   enforced   policies, plus FORCE ROW LEVEL SECURITY, which extends them to the
#              table owner too. It changes nothing for nexus_app, which ENABLE
#              already binds; it matters if a service ever connects as the owner.
#
# NEXUS_APPLY_RLS=1 and NEXUS_RLS_ENFORCE=1 are still honoured as aliases so an
# existing runbook does not silently come to mean something else.
step "tenant isolation posture"
POSTURE="$(resolve_posture)"
if [ -z "$POSTURE" ]; then
  POSTURE="off"
  if [ "${NEXUS_APPLY_RLS:-0}" = "1" ]; then
    POSTURE="policies"
    [ "${NEXUS_RLS_ENFORCE:-0}" = "1" ] && POSTURE="enforced"
    warn "NEXUS_APPLY_RLS/NEXUS_RLS_ENFORCE are deprecated; set NEXUS_RLS_POSTURE=${POSTURE}"
  fi
fi
case "$POSTURE" in
  off|role-only|policies|enforced) ;;
  *)
    fail "NEXUS_RLS_POSTURE=$POSTURE is not one of: off, role-only, policies, enforced"
    fail "Nothing was changed. Set a posture this deploy understands and re-run."
    on_failure "tenant isolation posture"
    ;;
esac
printf '  posture: %s\n' "$POSTURE" >&2

APP_PW="$(dotenv_value POSTGRES_APP_PASSWORD "$NEXUS_ENV_FILE")"
if is_placeholder "$APP_PW"; then
  fail "POSTGRES_APP_PASSWORD is not set in $NEXUS_ENV_FILE, so nexus_app would have no usable password."
  fail "Every service authenticates as POSTGRES_APP_USER, so no posture can succeed without it."
  on_failure "application role password"
fi

# The relay's own credential. It is checked here, before the security step, for
# the same reason as the app role's: the step sets the role's password, and a
# role whose password nobody sets is a relay that cannot log in.
RELAY_PW="$(dotenv_value POSTGRES_RELAY_PASSWORD "$NEXUS_ENV_FILE")"
if is_placeholder "$RELAY_PW"; then
  fail "POSTGRES_RELAY_PASSWORD is not set in $NEXUS_ENV_FILE, so outbox-relay cannot authenticate."
  fail "It reads every tenant's outbox as its own role; without the credential nothing is delivered."
  on_failure "relay role password"
fi

RLS_ARGS=()
RLS_COUNT=0
while IFS= read -r url; do
  [ -n "$url" ] || continue
  RLS_ARGS+=(--database "$url")
  RLS_COUNT=$((RLS_COUNT + 1))
done <<EOF
$(nexus_owner_db_urls)
EOF
if [ "$RLS_COUNT" -eq 0 ]; then
  fail "could not derive any database URL from the compose config"
  on_failure "tenant isolation posture"
fi

RLS_SCRIPT="$REPO_ROOT/scripts/db/apply-rls.sh"
if [ "$POSTURE" = "off" ] && [ "${#RLS_FILE_ARGS[@]}" -eq 0 ]; then
  warn "row-level security: this deploy installs no policies (NEXUS_RLS_POSTURE=off)."
  warn "  it also does not create nexus_app, and every service connects as nexus_app,"
  warn "  so the posture gate below will stop this deploy. NEXUS_RLS_POSTURE=role-only"
  warn "  creates the role without the policies."
elif [ ! -f "$RLS_SCRIPT" ]; then
  if [ "${NEXUS_ALLOW_MISSING_RLS:-0}" = "1" ]; then
    warn "scripts/db/apply-rls.sh is missing and NEXUS_ALLOW_MISSING_RLS=1."
    warn "The application role is NOT created; use this only on a throwaway host."
  else
    fail "scripts/db/apply-rls.sh is missing from the working tree, so neither the application role nor the policies can be installed."
    fail "The deploy stops here rather than starting a stack that cannot authenticate."
    fail "Land the security slice, or set NEXUS_ALLOW_MISSING_RLS=1 on a throwaway host only."
    on_failure "row-level security"
  fi
else
  command -v psql >/dev/null 2>&1 || {
    fail "psql is not on this host and scripts/db/apply-rls.sh needs it."
    fail "Install it with scripts/prod/provision.sh --apply (postgresql-client) and re-run."
    on_failure "row-level security"
  }
  POSTURE_ARGS=(--posture "$POSTURE")
  case "$POSTURE" in
    role-only)
      printf '  creating nexus_app and its grants; installing no policies\n' >&2
      ;;
    policies)
      printf '  installing the tenant policies, without FORCE\n' >&2
      ;;
    enforced)
      printf '  installing the tenant policies with FORCE ROW LEVEL SECURITY\n' >&2
      ;;
    off)
      printf '  default posture off; the posture file decides which databases are installed\n' >&2
      ;;
  esac
  if [ "${#RLS_FILE_ARGS[@]}" -gt 0 ]; then
    printf '  per-database posture (%s):\n' "$NEXUS_RLS_POSTURE_FILE" >&2
    for ((_i = 0; _i < ${#RLS_ARGS[@]}; _i += 2)); do
      _url="${RLS_ARGS[$((_i + 1))]}"
      if _p="$(posture_for "$_url" "" "$POSTURE")"; then :; else _p="(none declared)"; fi
      printf '    %-24s %s\n' "$(db_name_from_url "$_url")" "$_p" >&2
    done
  fi
  # The role password comes from the same secret the services use, so the role
  # and the DATABASE_URLs can never disagree.
  SWEEPER_PW="$(dotenv_value POSTGRES_SWEEPER_PASSWORD "$NEXUS_ENV_FILE")"
  if ! NEXUS_APP_DB_PASSWORD="$APP_PW" NEXUS_RELAY_DB_PASSWORD="$RELAY_PW" NEXUS_SWEEPER_DB_PASSWORD="$SWEEPER_PW" bash "$RLS_SCRIPT" "${POSTURE_ARGS[@]}" "${RLS_FILE_ARGS[@]}" "${RLS_ARGS[@]}"; then
    on_failure "row-level security ($POSTURE)"
  fi
  ok "security step applied to $RLS_COUNT database(s); default posture '$POSTURE'"
fi

# ── 4a-bis. posture gate ────────────────────────────────────────────────────
# Reconcile what is installed against what the posture says, and name the
# tables. A deploy that gets past this has proved the application role exists,
# can log in over the URL the services use, owns nothing, and that the set of
# policied tables is the one the declared posture explains. Without this, "RLS
# is off" is an absence; with it, it is a statement.
# >>> posture gate (extracted and exercised by scripts/prod/__tests__/deploy-posture.test.sh)
step "tenant isolation posture gate"
if ! NEXUS_APP_DB_PASSWORD="$APP_PW" NEXUS_RELAY_DB_PASSWORD="$RELAY_PW" NEXUS_SWEEPER_DB_PASSWORD="$SWEEPER_PW" bash "$HERE/verify-rls-posture.sh" \
      --posture "$POSTURE" "${RLS_FILE_ARGS[@]}" "${RLS_ARGS[@]}"; then
  fail "the installed tenant-isolation state does not match the declared posture."
  fail "Nothing was started. Fix the catalog, or change the declared posture, then re-run."
  on_failure "tenant isolation posture gate"
fi
# <<< posture gate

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
start_the_stack() {
  nexus_compose up -d --wait --wait-timeout "$TIMEOUT" --remove-orphans 2>&1 | tail -n 40 \
    || { printf 'docker compose up did not reach a healthy state\n' >&2; return 1; }
}
fail_step "start" start_the_stack

# ── 7. health gate ──────────────────────────────────────────────────────────
step "health gate"
fail_step "health gate" bash "$HERE/health-gate.sh" --timeout "$TIMEOUT" --env-file "$NEXUS_ENV_FILE"

# ── 7b. tenant smoke test ───────────────────────────────────────────────────
# Two claims, tested separately: that the product works in the configuration this
# deploy ships, and that this same configuration has no database-level isolation
# beyond the tables whose own service migrations enable it. A smoke test that
# proves only the first passes just as happily on a system with no isolation at
# all. The posture is passed through, because the second claim is only a claim
# about the postures that install no policies.
step "tenant smoke test (two separate claims)"
tenant_smoke() {
  NEXUS_RLS_POSTURE="$POSTURE" bash "$HERE/tenant-smoke.sh" --env-file "$NEXUS_ENV_FILE"
}
fail_step "tenant smoke test" tenant_smoke

# ── 8. record ───────────────────────────────────────────────────────────────
step "recording the release as known-good"
# The skip flags go into the record on purpose. A release recorded after
# --skip-migrations used to be identical, in the state file rollback reads, to a
# fully migrated one, so the next operator had no way to know the schema under a
# known-good release had not been brought forward by the deploy that recorded it.
snapshot_outcome
if ! IMAGE_TAG="$TAG" GIT_SHA="$GIT_SHA" BUILT_AT="$DEPLOY_STARTED" \
     SKIP_MIGRATIONS="$SKIP_MIGRATIONS" SKIP_BACKUP="$SKIP_BACKUP" \
     SNAPSHOT_STATUS="$SNAPSHOT_STATUS" SNAPSHOT_REASON="$SNAPSHOT_REASON" \
     NEXUS_DIR="$REPO_ROOT" NEXUS_STATE_FILE="$STATE_FILE" \
     REGISTRY="$(dotenv_value REGISTRY "$NEXUS_ENV_FILE" || true)" \
     GHCR_OWNER="$(dotenv_value GHCR_OWNER "$NEXUS_ENV_FILE" || true)" \
     sh "$REPO_ROOT/scripts/rollback.sh" record; then
  warn "the deploy is healthy but recording the known-good release failed; rollback will not have this target"
fi

if ! write_evidence "success" ""; then
  fail "the stack is up and passed its health gate, but this deploy could not be recorded."
  fail "Treat the release as unrecorded: the next deploy has no known-good entry to roll back to."
  exit 1
fi

step "deploy complete"
DOMAIN_VALUE="$(dotenv_value DOMAIN "$NEXUS_ENV_FILE")"
cat >&2 <<SUMMARY
  release      $TAG (${GIT_SHA:0:12} on $GIT_BRANCH)
  url          $( [ -n "$DOMAIN_VALUE" ] && echo "https://$DOMAIN_VALUE" || echo 'http://127.0.0.1:3100' )
  evidence     $EVIDENCE_DIR/$DEPLOY_ID.json
  snapshot     ${SNAPSHOT_RECORD:-none}
  rollback     sudo scripts/rollback.sh
  next         scripts/prod/rollback-drill.sh   # proves the rollback target still pulls
SUMMARY
