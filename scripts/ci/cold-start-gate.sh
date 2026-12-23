#!/usr/bin/env bash
# Nexus cold-start gate — empty volumes to every healthcheck passing, or a red
# that names the container and the healthcheck it never reached.
#
# The defect this exists for: a service that awaits its broker before it listens
# has no way to serve /health while the broker is not up. On a first deploy there
# is no previous release to roll back to, so "the stack comes up" was a claim
# nobody had tested end to end. This gate tests it end to end, from nothing.
#
# What it does, in this order:
#
#   1. preconditions   docker + compose + jq + psql + openssl, a project with no
#                      volumes, and a tag whose images exist
#   2. runtime env     scripts/prod/secrets-init.sh writes a real dotenv with real
#                      random values, outside the repository, exactly as a first
#                      deploy on a bare host does. No placeholder secret is used:
#                      a JWT_SECRET too short to parse would make a service fail
#                      for a reason that is the harness's fault, not the stack's.
#   3. datastores      postgres, pgbouncer and redis up and healthy
#   4. migrations      scripts/prod/migrate.sh --create-missing-dbs, on the same
#                      images, so a cold start reaches a migrated database
#   5. posture         scripts/db/apply-rls.sh, because every service authenticates
#                      as nexus_app and that role only exists once this has run
#   6. images          pulled, or built with --images build
#   7. start           docker compose up -d. Not --wait: this watches the stack
#                      itself, so a crash is named as a crash and not as a bare
#                      exit code from compose.
#   8. watch           every service running, every healthcheck healthy, and no
#                      container restarted, for two consecutive polls. A stack
#                      that is healthy for one instant does not pass. A container
#                      docker has marked unhealthy is given --unhealthy-grace
#                      seconds from the moment it was first seen unhealthy before
#                      that becomes fatal: a cold start of fifty containers can
#                      outlast three healthcheck retries without anything being
#                      wrong. The grace only moves when the red is decided. It
#                      never removes the red, and every poll and the verdict still
#                      name the container and its healthcheck.
#   9. verdict         green, or a diagnosis naming the container, the healthcheck
#                      command, its last output, and the container's last logs
#
# It fails rather than warns. There is no --warn, no allow-failure mode, and no
# continue-on-error in the workflow that calls it: the red is the point.
#
# Restarts are fatal, not tolerated. A cold start that needed one restart is the
# "works by luck" shape this gate exists to catch: a service that owns a connect
# deadline does not need restarting, because it serves while it retries. The
# --allow-restarts flag exists for investigating a stack known to do this, and
# nothing in CI passes it.
#
# Exit codes: 0 the stack reached a clean cold start; 1 it did not; 2 the gate
# could not run (missing tool, dirty project, no image), which is not a verdict
# about the stack and says so.
#
#   scripts/ci/cold-start-gate.sh                 # pull the current tag's images
#   scripts/ci/cold-start-gate.sh --check-config  # render only; do not pull or start anything
#   scripts/ci/cold-start-gate.sh --images build  # build them on this host
#   scripts/ci/cold-start-gate.sh --auth-tenant-smoke    # prove password login and tenant-scoped API reads
#   scripts/ci/cold-start-gate.sh --deal-timeline-smoke  # prove one deal creation reaches its timeline
#   scripts/ci/cold-start-gate.sh --keep          # leave the stack up to look at
#   scripts/ci/cold-start-gate.sh --skip-setup    # the stack is already migrated
#   scripts/ci/cold-start-gate.sh --timeout 900 --poll-interval 5
#   scripts/ci/cold-start-gate.sh --migration-timeout 2400  # override the migration deadline
#   scripts/ci/cold-start-gate.sh --unhealthy-grace 0   # no grace: unhealthy is fatal at once
# The disposable cold-start workspaces use synthetic identities only.
export NEXUS_REGISTRATION_MODE=pilot
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/../prod/lib.sh"
# shellcheck source=scripts/prod/sweeper-lines.sh
. "$HERE/../prod/sweeper-lines.sh"

TIMEOUT=900
UP_TIMEOUT=600
# Everything before the watch loop used to be unbounded, so a slow runner turned
# a gate with a 900s deadline into a step that died on the workflow's 60-minute
# cap with nothing named: run 49275054806 sat in the migration phase for 28
# minutes, 26 of 30 datasources done at ~58s each, and looked hung because
# nothing bounded it. The budget below is what the gate allows itself overall;
# the migration phase gets what is left after reserving the time the phases
# after it need, and fails naming the service it stopped on.
TOTAL_BUDGET=3300
GATE_T0="$(date +%s)"
MIGRATION_TIMEOUT=0
POLL_INTERVAL=5
STABLE_POLLS=2
UNHEALTHY_GRACE=180
ALLOW_RESTARTS=0
IMAGES="pull"
KEEP=0
SKIP_SETUP=0
CHECK_CONFIG=0
AUTH_TENANT_SMOKE=0
DEAL_TIMELINE_SMOKE=0
ONLY=""
PROJECT="${COLD_START_PROJECT:-nexus-coldstart}"
ENV_FILE=""
TAG="${IMAGE_TAG:-}"
# The posture this run installed, which decides what each cross-tenant sweep is
# required to print. It is assigned again in the setup phase; it also has to exist
# before the watch loop, because the sweeper stage runs on the green path even
# with --skip-setup, and an unbound POSTURE there made the stage die under `set -u`
# before it could judge anything.
POSTURE="${NEXUS_RLS_POSTURE:-role-only}"

# The header above is the help text. It used to be a fixed line range, which
# silently dropped the last lines of help the first time a flag was added to it;
# this prints the leading comment block instead, whatever its length.
usage() { awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "${BASH_SOURCE[0]}"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --timeout) TIMEOUT="${2:-900}"; shift 2 ;;
    --up-timeout) UP_TIMEOUT="${2:-600}"; shift 2 ;;
    --migration-timeout) MIGRATION_TIMEOUT="${2:-0}"; shift 2 ;;
    --poll-interval) POLL_INTERVAL="${2:-5}"; shift 2 ;;
    --stable-polls) STABLE_POLLS="${2:-2}"; shift 2 ;;
    --unhealthy-grace) UNHEALTHY_GRACE="${2:-180}"; shift 2 ;;
    --allow-restarts) ALLOW_RESTARTS="${2:-0}"; shift 2 ;;
    --images) IMAGES="${2:-pull}"; shift 2 ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --services) ONLY="${2:-}"; shift 2 ;;
    --project) PROJECT="${2:-nexus-coldstart}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --auth-tenant-smoke) AUTH_TENANT_SMOKE=1; shift ;;
    --deal-timeline-smoke) DEAL_TIMELINE_SMOKE=1; shift ;;
    --skip-setup) SKIP_SETUP=1; shift ;;
    --check-config) CHECK_CONFIG=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" 2 ;;
  esac
done

nexus_cd_repo
REPO_ROOT="$(pwd)"

for c in docker jq psql openssl; do
  command -v "$c" >/dev/null 2>&1 || die "the cold-start gate needs '$c' on PATH" 2
done
docker compose version >/dev/null 2>&1 || die "docker compose v2 is required" 2
smoke_flags=""
[ "$AUTH_TENANT_SMOKE" -eq 1 ] && smoke_flags="--auth-tenant-smoke"
[ "$DEAL_TIMELINE_SMOKE" -eq 1 ] && smoke_flags="${smoke_flags:+$smoke_flags, }--deal-timeline-smoke"
if [ -n "$smoke_flags" ]; then
  [ "$SKIP_SETUP" -eq 0 ] && [ "$CHECK_CONFIG" -eq 0 ] && [ -z "$ONLY" ] \
    || die "the requested smoke stage requires a full, freshly set up stack ($smoke_flags)" 2
  command -v node >/dev/null 2>&1 || die "the requested smoke stage needs Node.js 22 ($smoke_flags)" 2
fi

# A project of its own, so this can never start against the stack that is
# serving, and so "the volumes are empty" is a fact the gate checked rather than
# a property of whatever directory the job happened to run in.
export COMPOSE_PROJECT_NAME="$PROJECT"

if [ -n "$TAG" ]; then export IMAGE_TAG="$TAG"; fi
[ -n "${IMAGE_TAG:-}" ] || die "set --tag or IMAGE_TAG: the production compose renders the tag as 'release-tag-required' otherwise" 2
export IMAGE_TAG
export REGISTRY="${REGISTRY:-ghcr.io}"
# Derive the owner from the clone's own remote rather than defaulting to a
# literal. Compose gives the shell environment precedence over --env-file, so an
# export here overrides the GHCR_OWNER the generated dotenv carries, and a
# default of nexus-crm made the gate pull ghcr.io/nexus-crm while CI pushes
# ghcr.io/<repository owner>.
if [ -z "${GHCR_OWNER:-}" ]; then
  GHCR_OWNER="$(git -C "$REPO_ROOT" config --get remote.origin.url 2>/dev/null \
    | sed -E 's#^.*[:/]([^/]+)/[^/]+$#\1#; s#\.git$##' | tr '[:upper:]' '[:lower:]')"
fi
[ -n "${GHCR_OWNER:-}" ] || die "could not determine GHCR_OWNER from the clone's remote; set GHCR_OWNER" 2
export GHCR_OWNER
export GIT_SHA="${GIT_SHA:-$IMAGE_TAG}"
export BUILT_AT="${BUILT_AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

TOUCHED=0
GENERATED_ENV=0
cleanup() {
  if [ "$TOUCHED" -eq 0 ]; then
    [ "$GENERATED_ENV" -eq 1 ] && rm -f "$ENV_FILE"
    return 0
  fi
  if [ "$KEEP" -eq 1 ]; then
    warn "leaving the stack up (--keep): docker compose -p $PROJECT ps -a"
    return 0
  fi
  log "removing project $PROJECT, containers and volumes, so the next run is a cold start"
  nexus_compose down -v --remove-orphans >/dev/null 2>&1 \
    || warn "could not remove project $PROJECT; a later run may not start empty"
  [ "$GENERATED_ENV" -eq 1 ] && rm -f "$ENV_FILE"
  return 0
}
trap cleanup EXIT

# ─── 1. preconditions ───────────────────────────────────────────────────────
step "preconditions"
EXISTING_VOLUMES="$(docker volume ls --filter "label=com.docker.compose.project=$PROJECT" -q 2>/dev/null)"
if [ -n "$EXISTING_VOLUMES" ]; then
  fail "project $PROJECT already has volumes, so this would not be a cold start:"
  printf '%s\n' "$EXISTING_VOLUMES" | sed 's/^/         /' >&2
  fail "remove them first: docker compose -p $PROJECT down -v"
  exit 2
fi
ok "project $PROJECT has no volumes: this run starts from nothing"

# ─── 2. runtime env ─────────────────────────────────────────────────────────
step "runtime env"
if [ -z "$ENV_FILE" ]; then
  ENV_FILE="$(mktemp "${TMPDIR:-/tmp}/nexus-cold-start.XXXXXXXX")" || die "could not allocate the runtime dotenv" 2
  GENERATED_ENV=1
  if ! bash "$REPO_ROOT/scripts/prod/secrets-init.sh" \
        --domain coldstart.nexus.internal --target "$ENV_FILE" --force >&2; then
    fail "could not generate a runtime dotenv, so nothing can be started"
    exit 2
  fi
  ok "runtime dotenv generated at $ENV_FILE (mode 0600, outside the repository)"
else
  [ -f "$ENV_FILE" ] || die "no runtime dotenv at $ENV_FILE" 2
  ok "runtime dotenv: $ENV_FILE"
fi

# Keycloak runs in production mode here (`start`, not `start-dev`) and refuses to
# boot without a hostname: "Strict hostname resolution configured but no hostname
# setting provided". CI has no public hostname, so strict resolution goes off for
# this run and the issuer is request-derived. Compose gives the shell environment
# precedence over --env-file, so these two override what secrets-init wrote
# without editing the file. Production keeps strict on, which is what stops a
# spoofed Host header from rewriting the issuer.
export KC_HOSTNAME_STRICT=false
export KEYCLOAK_HOSTNAME=
export NEXUS_ENV_FILE="$ENV_FILE"
# Dedicated loopback bindings avoid colliding with other runner HTTPS listeners.
export NEXUS_EDGE_HTTP=127.0.0.1:18080 NEXUS_EDGE_HTTPS=127.0.0.1:18443

# Render with the same dotenv and profile the rest of the gate will use.
# Capture stdout and withhold raw stderr: either can include runtime values.
if SERVICES="$(nexus_compose config --services 2>/dev/null)"; then
  [ -n "$SERVICES" ] || die "Compose listed zero services (profile $NEXUS_COMPOSE_PROFILE)" 2
else
  die "Compose config --services failed (exit $?, profile $NEXUS_COMPOSE_PROFILE); check the configured dotenv and production Compose files" 2
fi
SERVICES="$(sort <<< "$SERVICES")"
ok "$(printf '%s\n' "$SERVICES" | grep -c .) services in the production project (${NEXUS_TARGET_COMPOSE_FILES[*]}, profile $NEXUS_COMPOSE_PROFILE)"

# Resolve healthchecks now so a subsequent failure can name the actual check.
if CONFIG_JSON="$(nexus_compose config --format json 2>/dev/null)"; then
  [ -n "$CONFIG_JSON" ] || die "Compose returned empty healthcheck configuration" 2
else
  die "Compose config --format json failed (exit $?, profile $NEXUS_COMPOSE_PROFILE); check the configured dotenv and production Compose files" 2
fi
if [ "$CHECK_CONFIG" -eq 1 ]; then
  ok "cold-start configuration rendered; no images pulled or containers started"
  exit 0
fi

healthcheck_of() {
  printf '%s' "$CONFIG_JSON" | jq -r --arg s "$1" '
    .services[$s].healthcheck.test // empty
    | if type == "array" then .[1:] | join(" ") else . end' 2>/dev/null
}

# ─── 3-5. the cold path a first deploy takes ────────────────────────────────
if [ "$SKIP_SETUP" -eq 1 ]; then
  warn "--skip-setup: not starting datastores, not migrating, not installing the application role"
else
  step "datastores"
  DATASTORES=""
  for s in $NEXUS_TARGET_DATASTORE_SERVICES; do
    grep -qx -- "$s" <<< "$SERVICES" && DATASTORES="$DATASTORES $s"
  done
  TOUCHED=1
  # --wait-timeout bounds this; the containers it leaves behind are the evidence
  # if it fails, so the project is left in place and the trap cleans it up.
  if ! nexus_compose up -d --wait --wait-timeout 240 $DATASTORES >&2; then
    fail "the datastores did not become healthy, so no service could have started"
    # Name what the datastores actually did. This is the red a first deploy gets
    # when the broker never answers its own healthcheck: without this the report
    # would say "datastores" and leave the operator to guess which one.
    printf 'datastore state at failure:\n' >&2
    nexus_compose ps -a --format json 2>/dev/null | jq -s 'flatten' 2>/dev/null \
      | jq -r '.[] | "  \(.Name) (\(.Service)): \(.State) \(.Health // "no healthcheck")"' >&2 \
      || printf '  (no containers to report)\n' >&2
    for s in $DATASTORES; do
      printf -- '--- %s healthcheck: %s\n' "$s" "$(healthcheck_of "$s")" >&2
      nexus_compose logs --tail=20 "$s" 2>&1 | sed 's/^/    /' >&2 || true
    done
    exit 1
  fi
  ok "datastores healthy:$DATASTORES"

  step "migrations"
  # The deadline. Everything before the watch loop is unbounded, and the migration
  # phase is the longest of those phases: one minute per service on a slow runner.
  # Without a bound the only thing that stops it is the workflow's 60-minute cap,
  # which names nothing. The default is whatever is left of the gate's budget once
  # up and the watch have their time reserved.
  if [ "${MIGRATION_TIMEOUT:-0}" -gt 0 ] 2>/dev/null; then
    mig_budget="$MIGRATION_TIMEOUT"
    mig_basis="--migration-timeout"
  else
    mig_budget=$(( TOTAL_BUDGET - ( $(date +%s) - GATE_T0 ) - UP_TIMEOUT - TIMEOUT ))
    [ "$mig_budget" -ge 300 ] || mig_budget=300
    mig_basis="what is left of the ${TOTAL_BUDGET}s gate budget after reserving ${UP_TIMEOUT}s for up and ${TIMEOUT}s for the watch"
  fi
  mig_total="$(grep -c '_DATABASE_URL=' "$NEXUS_ENV_FILE" 2>/dev/null || true)"
  [ -n "${mig_total:-}" ] || mig_total=0
  log "  migration phase bounded at ${mig_budget}s (${mig_basis}); ${mig_total} datasource(s) to apply"
  mig_log="$(mktemp)"
  mig_rc=0
  IMAGE_TAG="$IMAGE_TAG" GIT_SHA="$GIT_SHA" timeout "$mig_budget" \
    bash "$REPO_ROOT/scripts/prod/migrate.sh" --create-missing-dbs --env-file "$NEXUS_ENV_FILE" 2>&1 \
    | tee "$mig_log" >&2 || mig_rc=$?
  # migrate.sh prints "migrations applied" or "already up to date" per service,
  # and prints nothing at all for a service with no migrations directory (the
  # outbox-relay has a datasource URL and no migrations, so a cold start reports
  # 29 services for 30 URLs). Count both phrases, and never print the URL count
  # as if it were the number of services that had work to do: "29 of 30" reads
  # as a failure and is not one.
  mig_done="$(grep -cE ': migrations applied|: already up to date' "$mig_log" 2>/dev/null || true)"
  [ -n "${mig_done:-}" ] || mig_done=0
  mig_last="$(grep -o '[A-Za-z0-9_-]*: migrations applied' "$mig_log" 2>/dev/null | tail -1 | sed 's/: migrations applied$//' || true)"
  if [ "$mig_rc" -ne 0 ]; then
    mig_left=$(( mig_total - mig_done ))
    [ "$mig_left" -ge 0 ] || mig_left=0
    if [ "$mig_rc" -eq 124 ]; then
      fail "migrations did not finish within ${mig_budget}s: ${mig_done} service(s) migrated, at most ${mig_left} of the ${mig_total} datasources left, the last one completed was ${mig_last:-none}. This phase has no other deadline, so this line is what names a slow runner instead of the workflow's 60-minute cap ending the step with no cause. If the host is genuinely this slow, raise the bound with --migration-timeout."
    else
      fail "migrations did not apply (exit ${mig_rc}) after ${mig_done} service(s), the last one completed was ${mig_last:-none}, so a cold start would reach an empty database"
    fi
    rm -f "$mig_log"
    exit 1
  fi
  rm -f "$mig_log"
  ok "migrations applied for ${mig_done} service(s)"

  step "tenant isolation posture"
  # role-only: the application role exists and is granted, no policies. Every
  # service authenticates as nexus_app, so with 'off' nothing can log in and the
  # gate would be red for a reason that has nothing to do with the stack.
  POSTURE="${NEXUS_RLS_POSTURE:-role-only}"
  APP_PW="$(dotenv_value POSTGRES_APP_PASSWORD "$NEXUS_ENV_FILE")"
  RELAY_PW="$(dotenv_value POSTGRES_RELAY_PASSWORD "$NEXUS_ENV_FILE")"
  # The sweeper's credential, so the gate installs the role the sweeps connect as.
  # Without it every cross-tenant sweep fails to authenticate and only logs it,
  # and the gate is green over a stack whose cross-tenant work is switched off.
  SWEEPER_PW="$(dotenv_value POSTGRES_SWEEPER_PASSWORD "$NEXUS_ENV_FILE")"
  if [ -z "$SWEEPER_PW" ]; then
    fail "the runtime dotenv has no POSTGRES_SWEEPER_PASSWORD, so the sweeper role would be created without a password and every cross-tenant sweep would fail to authenticate"
    exit 1
  fi
  RLS_ARGS=()
  DB_COUNT=0
  while IFS= read -r url; do
    [ -n "$url" ] || continue
    RLS_ARGS+=(--database "$url")
    DB_COUNT=$((DB_COUNT + 1))
  done <<EOF
$(nexus_owner_db_urls)
EOF
  if [ "$DB_COUNT" -eq 0 ]; then
    fail "could not derive any database URL from the compose configuration"
    exit 2
  fi
  if ! NEXUS_APP_DB_PASSWORD="$APP_PW" NEXUS_RELAY_DB_PASSWORD="$RELAY_PW" NEXUS_SWEEPER_DB_PASSWORD="$SWEEPER_PW" \
       bash "$REPO_ROOT/scripts/db/apply-rls.sh" --posture "$POSTURE" "${RLS_ARGS[@]}" >&2; then
    fail "the tenant isolation posture '$POSTURE' was not installed, so nexus_app may not exist"
    exit 1
  fi
  ok "posture installed: $POSTURE ($DB_COUNT databases)"
fi

# ─── 6. images ──────────────────────────────────────────────────────────────
step "images (tag $IMAGE_TAG, $IMAGES)"
# The request, printed before anything is pulled. A run that fails earlier in the
# gate used to name no commit at all: record_gated_commit runs after the pull, so
# the two policies failures on 2026-12-14 were reported without one. This line is
# what the run was asked to gate; the fact is still read from the images the
# stack starts, below, and the two disagreeing is itself a finding.
ok "requested gated commit: $IMAGE_TAG (what this run was asked to gate, not yet what it runs)"
if [ "$IMAGES" = "build" ]; then
  if ! nexus_compose build >&2; then
    fail "the images did not build"
    exit 2
  fi
  ok "images built on this host"
else
  if ! nexus_compose pull --quiet >&2; then
    fail "the release images for tag $IMAGE_TAG could not be pulled"
    fail "this is not a verdict about the stack: the gate cannot start images it does not have"
    exit 2
  fi
  ok "images pulled"
fi

# ─── 6b. what the gate is actually about to start ───────────────────────────
# The tag is what was asked for; the digest is what runs. A verdict that names
# only a tag cannot be checked against the thing it started, and reading a sha
# off the run object instead of the gate's own output is how a run gets
# attributed to a commit it never touched. So the images are recorded twice: into
# the artifact, and on stdout where a reader of the run log will see them.
record_images() {
  local dir="$REPO_ROOT/.gate-logs"
  mkdir -p "$dir"
  {
    printf 'service\timage\tdigest\timage_id\n'
    nexus_compose config --format json 2>/dev/null \
      | jq -r '.services | to_entries[] | "\(.key)\t\(.value.image // "-")"' 2>/dev/null \
      | while IFS="$(printf '\t')" read -r svc image; do
          [ -n "$svc" ] || continue
          local digest image_id
          digest="$(docker image inspect --format '{{join .RepoDigests ","}}' "$image" 2>/dev/null || true)"
          image_id="$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)"
          printf '%s\t%s\t%s\t%s\n' "$svc" "$image" "${digest:--}" "${image_id:--}"
        done
  } > "$dir/images.txt" 2>&1 || true

  log "images this run starts (tag $IMAGE_TAG), as resolved on this host:"
  sed -n '2,$p' "$dir/images.txt" 2>/dev/null \
    | awk -F'\t' '{ printf "       %-28s %s %s\n", $1, $2, ($3 != "-" && $3 != "" ? $3 : $4) }' >&2 || true

  record_gated_commit
}

# What this run actually gated, read from the images it starts rather than from
# the event that triggered it.
#
# The run object's head_sha is the commit that triggered the workflow, and on a
# re-run or a delayed run that is not the commit whose images get pulled: on
# 2026-12-12 it was wrong in 12 of 20 runs, and two diagnoses of mine were
# attributed to the wrong commit because of it. The image references the stack
# runs are the fact. So: one line, from them, in the log and in the step summary,
# and a refusal if they disagree with each other.
record_gated_commit() {
  local tags gated
  tags="$(sed -n '2,$p' "$dir/images.txt" 2>/dev/null \
    | awk -F'\t' '$2 ~ /ghcr\.io\// && $2 !~ /@/ { n = split($2, a, ":"); print a[n] }' \
    | sort -u)"
  if [ -z "$tags" ]; then
    warn "no registry image reference was resolved, so this run cannot name the commit it gated"
    return 0
  fi
  if [ "$(printf '%s\n' "$tags" | wc -l)" -gt 1 ]; then
    fail "the stack spans more than one image tag, so this run gated more than one commit: $(printf '%s' "$tags" | tr '\n' ' ')"
  fi
  gated="$tags"
  ok "gated commit: $gated (read from the image tag this stack runs)"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      printf '### Cold start gate gated `%s`\n\n' "$gated"
      printf 'Read from the image tag the stack runs, not from the run object. Triggering event said `%s`.\n\n' \
        "${GITHUB_SHA:-unknown}"
    } >> "$GITHUB_STEP_SUMMARY" || true
  fi
}

record_images

# ─── port holders ───────────────────────────────────────────────────────────
# A bind failure was the one red this gate could not name. On 2026-12-15 caddy
# failed with "failed to bind host port 0.0.0.0:443/tcp: address already in use",
# the gate watched a container that stayed in "created" for 900s, and the artifact
# held nothing that said who held the port: docker ps listed only this project's
# containers and nothing captured a host listener. A gate that cannot name what
# stopped it is a rumour, so this writes both views before the start and again
# when the start fails. It costs one ss and one docker ps, and it never changes a
# verdict.
port_holders() {
  local why="$1"
  {
    printf '=== host listeners (%s) ===\n' "$why"
    if command -v ss >/dev/null 2>&1; then
      ss -lntp 2>&1 || true
    elif command -v netstat >/dev/null 2>&1; then
      netstat -lntp 2>&1 || true
    else
      printf 'neither ss nor netstat is installed\n'
    fi
    printf '\n=== containers publishing a host port (%s) ===\n' "$why"
    docker ps -a --format 'table {{.ID}}\t{{.Names}}\t{{.Ports}}\t{{.Status}}' 2>&1 || true
    printf '\n'
  } >&2
}

# ─── 7. start ───────────────────────────────────────────────────────────────
step "starting the stack"
TOUCHED=1
UP_STARTED="$(date +%s)"
# timeout needs a program, not a shell function, so the compose call is re-made in
# a subshell that sources the same lib.sh. Every value it reads is exported above,
# so the subshell starts the same project with the same tag.
port_holders "before compose up"
if ! timeout "$UP_TIMEOUT" bash -c 'cd "$1" && . scripts/prod/lib.sh && nexus_compose up -d --remove-orphans' _ "$REPO_ROOT" >&2; then
  # compose waits for service_healthy dependencies during up, so a timeout here
  # is usually a datastore that never became healthy. Do not exit: the watch
  # below is what names the container and the healthcheck, and that is the useful
  # output even when up itself gave up. The listeners are written again here
  # because a bind failure leaves its only trace in the compose output above.
  port_holders "after compose up failed"
  warn "docker compose up did not return cleanly within ${UP_TIMEOUT}s; watching the containers it did create"
fi
ok "start returned after $(( $(date +%s) - UP_STARTED ))s; watching"

# ─── 8. watch ───────────────────────────────────────────────────────────────
# `docker compose ps --format json` emits either an array or one object per line
# depending on the compose version; normalise both. Same normalisation as
# scripts/prod/health-gate.sh, so the two gates read the same document.
ps_json() { nexus_compose ps -a --format json 2>/dev/null | jq -s 'flatten' 2>/dev/null; }

# ─── bounded calls ──────────────────────────────────────────────────────────
# The watch checks its deadline BETWEEN iterations, so a single docker or compose
# call that never returns is the only way this gate can overrun its own ceiling.
# On 2026-12-15 it did exactly that: TIMEOUT 900, step 7 ran 26m09s, and the run
# had already passed its deadline before the verdict began. The verdict is the
# other half of the same hazard: dump_state makes seven compose calls against
# kafka and zookeeper, and each blocks for as long as the container it talks to
# feels like blocking.
#
# Everything in the watch and in the verdict runs under bounded(), which kills
# the call at its bound, says which call it was, and returns 124 so the caller
# treats it as unreadable rather than waiting. A call that hits its bound is a
# fact about the run, not a reason to burn another ten minutes.
BOUNDED_DEFAULT="${BOUNDED_DEFAULT:-15}"

bounded() {  # <seconds> <label> <function-or-command...>
  local secs="$1" label="$2"
  shift 2
  local pid rc=0 waited=0 out
  out="$(mktemp)"
  # stdout goes to a file, not to the caller's pipe. A child that outlived the
  # kill would hold the pipe open and the command substitution would block until
  # that child finished, which is the overrun this exists to prevent: measured,
  # a 3s bound on a 30s call returned at 30s before this line, and at 4s after.
  ( "$@" >"$out" ) &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge "$secs" ]; then
      pkill -TERM -P "$pid" 2>/dev/null || true
      kill -TERM "$pid" 2>/dev/null || true
      sleep 1
      pkill -KILL -P "$pid" 2>/dev/null || true
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      rm -f "$out"
      printf '  %s did not answer within %ss, so it is treated as unreadable rather than slow\n' \
        "$label" "$secs" >&2
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid" || rc=$?
  cat "$out"
  rm -f "$out"
  return "$rc"
}

expected_services() {
  if [ -n "$ONLY" ]; then printf '%s\n' $ONLY; return; fi
  printf '%s\n' "$SERVICES"
}

# Restart counts come from docker, not from compose. compose ps reports the
# current state, and a container that crashed twice and is healthy now looks
# identical there to one that never crashed. The restart count is the evidence.
container_facts() {
  local ids
  ids="$(nexus_compose ps -a -q 2>/dev/null)"
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  docker inspect $ids 2>/dev/null | jq -r '
    .[] | "\(.Config.Labels["com.docker.compose.service"]) \(.RestartCount) \(.State.Status) \(.State.ExitCode)"' 2>/dev/null
}

# When each service was first seen unhealthy, so the grace is measured from the
# first sighting rather than from the start of the run: a service that is fine for
# ten minutes and then goes unhealthy gets the full grace, not what is left of it.
GRACE_DIR="$(mktemp -d)"
trap 'rm -rf "$GRACE_DIR"' EXIT
unhealthy_since() { # <service> -> epoch of the first poll that saw it unhealthy
  local f="$GRACE_DIR/$1"
  [ -f "$f" ] || date +%s > "$f"
  cat "$f"
}
unhealthy_clear() { rm -f "$GRACE_DIR/$1"; }

# ─── sweeps ─────────────────────────────────────────────────────────────────
# The check lives in scripts/prod/sweeper-lines.sh, because the staging deploy
# runs the same one after it starts the stack at policies, where the positive
# five are the ones that must appear. One implementation, so the positive and
# the negative verdicts cannot drift apart; only the log source is local.
#
# IF YOU CONVERTED A SWEEP, UPDATE scripts/prod/sweeper-lines.sh IN THE SAME
# COMMIT. That table is the only other place that knows what each sweep prints,
# and it goes stale the moment a sweep's startup line changes: on 2026-12-16 the
# billing sweep was converted, its line became true and specific, and this stage
# went red calling a healthy sweep silent. The table is deliberately hand-kept
# rather than generated, because it is the posture table for the sweeper role and
# it disappears with the last sweep that uses that role. A red here that names
# one service and says "printed neither its positive nor its not-started line"
# is almost always this, and the fix is the table, not the service.
sweeper_provider_flag() { nexus_compose exec -T comm-service printenv NEXUS_EXTERNAL_PROVIDERS_ENABLED; }
sweeper_logs() { nexus_compose logs --no-color --tail=2000 "$1" 2>&1; }

# ─── browser-facing rewrites ────────────────────────────────────────────────
# next.config.mjs rewrites /bff/<domain>/... onto a service. When a rewrite is
# missing the browser gets Next's own HTML 404, so the feature looks broken
# rather than the route looking absent: that is how the portal Download PDF link
# and the quote PDF fetch sat pointed at localhost through green gates. This
# asks the web origin for two of those paths and requires the service's own
# error envelope back.
#
# What it proves: the rewrite exists, it reaches the service, and it answers
# with no session, so an anonymous customer is not bounced to /login. The
# public-path match that makes that true is a prefix rule in middleware.ts
# PUBLIC_PATHS, which is exactly the kind of rule that stops being true
# quietly, so a redirect here is a failure with its own message.
#
# What it cannot prove: that a real token or a signed-in user gets a PDF back.
# That needs credentials the gate does not have.
#
# Both requests are made from inside the web container against its own origin
# with no cookie, which is the anonymous browser case.
probe_bff_path() {  # <label> <url> [method]
  local label="$1" url="$2" method="${3:-GET}" js out verdict detail
  js="$(printf 'const url = "%s"; fetch(url, { method: "%s", redirect: "manual" }).then(async (r) => { const t = await r.text(); const ct = r.headers.get("content-type") || ""; const loc = r.headers.get("location") || ""; if (r.status >= 300 && r.status < 400) { console.log("REDIRECT " + r.status + " " + loc); return; } const env = /"success"\s*:\s*false/.test(t) && /"error"/.test(t); if ((/json/i.test(ct) || /^\s*\{/.test(t)) && env) { console.log("ENVELOPE " + r.status); return; } if (/html/i.test(ct)) { console.log("HTML " + r.status); return; } console.log("OTHER " + r.status + " " + ct.slice(0, 60)); }).catch((e) => { console.log("ERROR " + String(e).slice(0, 140)); });' "$url" "$method")"
  out="$(nexus_compose exec -T web node -e "$js" 2>&1 | tail -1 || true)"
  verdict="${out%% *}"
  detail="${out#* }"
  case "$verdict" in
    ENVELOPE)
      ok "$label: reached the service, status $detail, no session needed" ;;
    REDIRECT)
      fail "$label: the web origin redirected an anonymous request to ${detail#* } (status ${detail%% *}); this path must be served without a session"
      return 1 ;;
    HTML)
      fail "$label: the web origin answered with its own HTML $detail, so the /bff rewrite that should reach the service is missing"
      return 1 ;;
    *)
      fail "$label: no service envelope came back ($out)"
      return 1 ;;
  esac
  return 0
}

check_bff_rewrites() {
  local rc=0
  probe_bff_path "portal download, anonymous" 'http://127.0.0.1:3000/bff/portal/portal/gate-probe-not-a-token/download' GET || rc=1
  probe_bff_path "quote pdf, unauthenticated" 'http://127.0.0.1:3000/bff/documents/api/v1/documents/quotes/gate-probe-not-a-quote/pdf' POST || rc=1
  return "$rc"
}

START="$(date +%s)"
DEADLINE=$((START + TIMEOUT))
ATTEMPT=0
CLEAN_POLLS=0
PROBLEMS=""
FATAL=0

while :; do
  ATTEMPT=$((ATTEMPT + 1))
  SNAP="$(bounded "$BOUNDED_DEFAULT" "compose ps" ps_json)"
  FACTS="$(bounded "$BOUNDED_DEFAULT" "container facts" container_facts)"
  if [ -z "$SNAP" ] || [ "$SNAP" = "null" ]; then
    warn "no containers yet (poll $ATTEMPT)"
    [ "$(date +%s)" -lt "$DEADLINE" ] || break
    sleep "$POLL_INTERVAL"
    continue
  fi

  PROBLEMS=""
  FATAL=0
  for svc in $(expected_services); do
    read -r state health < <(printf '%s' "$SNAP" | jq -r --arg s "$svc" '
      [.[] | select(.Service == $s)] | first
      | if . == null then "missing missing" else "\(.State // "unknown") \(.Health // "")" end' 2>/dev/null)
    read -r restarts exit_code < <(printf '%s\n' "$FACTS" | awk -v s="$svc" '$1 == s { print $2, $4; f = 1 } END { if (!f) print "0 0" }')

    case "$state" in
      running)
        case "$health" in
          healthy|"")
            unhealthy_clear "$svc"
            if [ "${restarts:-0}" -gt "$ALLOW_RESTARTS" ]; then
              PROBLEMS="$PROBLEMS
       $svc|crash|running but restarted ${restarts} time(s), last exit code ${exit_code:-?}"
              FATAL=1
            fi
            ;;
          unhealthy)
            since="$(unhealthy_since "$svc")"
            age=$(( $(date +%s) - since ))
            if [ "$age" -lt "$UNHEALTHY_GRACE" ]; then
              # Inside the grace this is still named on every poll and in the
              # verdict, it just does not decide the run yet.
              PROBLEMS="$PROBLEMS
       $svc|starting|unhealthy for ${age}s, inside the ${UNHEALTHY_GRACE}s grace (poll $ATTEMPT)"
            else
              PROBLEMS="$PROBLEMS
       $svc|healthcheck|running, and its healthcheck has failed for good"
              FATAL=1
            fi
            ;;
          starting)
            PROBLEMS="$PROBLEMS
       $svc|starting|healthcheck still running (poll $ATTEMPT)"
            ;;
          *)
            PROBLEMS="$PROBLEMS
       $svc|healthcheck|health state '${health}'"
            FATAL=1
            ;;
        esac
        ;;
      exited|restarting|dead)
        PROBLEMS="$PROBLEMS
       $svc|crash|$state, exit code ${exit_code:-?}, ${restarts:-0} restart(s)"
        FATAL=1
        ;;
      *)
        PROBLEMS="$PROBLEMS
       $svc|missing|$state"
        ;;
    esac
  done

  if [ -z "$PROBLEMS" ]; then
    CLEAN_POLLS=$((CLEAN_POLLS + 1))
    if [ "$CLEAN_POLLS" -ge "$STABLE_POLLS" ]; then
      ok "all $(expected_services | grep -c .) services running, every healthcheck healthy, no restarts (${ATTEMPT} polls, $(( $(date +%s) - START ))s)"
      # The stack is up. Now ask the sweeps what they did, while the containers
      # still exist: the EXIT trap removes them and compose then has no logs.
      step "sweeper posture (each sweep names its state)"
      if ! bounded 120 "the sweeper check" check_sweeps; then
        fail "at least one cross-tenant sweep did not report the state its posture requires; see the lines above for which one and which state it printed"
        exit 1
      fi
      step "browser-facing rewrites (each /bff path reaches its service)"
      if ! bounded 120 "the browser-facing rewrite check" check_bff_rewrites; then
        fail "a browser-facing /bff path did not reach its service; see the line above for which one and what came back instead"
        exit 1
      fi
      if [ "$AUTH_TENANT_SMOKE" -eq 1 ]; then
        step "auth tenant smoke: password login -> token -> scoped CRM read"
        auth_bind="$(nexus_compose port auth-service 3000)" || die "could not resolve the auth service port" 1
        crm_bind="$(nexus_compose port crm-service 3001)" || die "could not resolve the CRM service port" 1
        NEXUS_AUTH_SMOKE_DISPOSABLE=1 NEXUS_AUTH_SMOKE_AUTH_URL="http://$auth_bind" \
          NEXUS_AUTH_SMOKE_CRM_URL="http://$crm_bind" node "$HERE/auth-tenant-smoke.mjs" || exit 1
      fi
      if [ "$DEAL_TIMELINE_SMOKE" -eq 1 ]; then
        step "deal timeline smoke: deal -> outbox -> Kafka -> timeline"
        # Resolve the ports from this project's containers, not another stack.
        auth_bind="$(nexus_compose port auth-service 3000)" || die "could not resolve the auth service port" 1
        crm_bind="$(nexus_compose port crm-service 3001)" || die "could not resolve the CRM service port" 1
        NEXUS_DEAL_SMOKE_DISPOSABLE=1 NEXUS_DEAL_SMOKE_AUTH_URL="http://$auth_bind" \
          NEXUS_DEAL_SMOKE_CRM_URL="http://$crm_bind" node "$HERE/deal-created-timeline-smoke.mjs" || exit 1
      fi
      exit 0
    fi
  else
    CLEAN_POLLS=0
    if [ "$ATTEMPT" -eq 1 ] || [ $((ATTEMPT % 6)) -eq 0 ]; then
      log "poll $ATTEMPT: $(printf '%s' "$PROBLEMS" | sed -e 's/^ *//' -e '/^$/d' | paste -sd ';' -)"
    fi
  fi

  # A container that has crashed, or whose healthcheck has already failed for
  # good, does not get better by waiting: docker does not restart an unhealthy
  # container, and restart: always keeps bringing a crashing one back. Fail now
  # with the diagnosis instead of burning the rest of the timeout.
  [ "$FATAL" -eq 1 ] && break
  [ "$(date +%s)" -ge "$DEADLINE" ] && break
  sleep "$POLL_INTERVAL"
done

# ─── 9. verdict ─────────────────────────────────────────────────────────────
ELAPSED=$(( $(date +%s) - START ))

diagnose_service() { # <service> <kind> <detail>
  local svc="$1" kind="$2" detail="$3"
  local hc container cid status streak last_output
  hc="$(healthcheck_of "$svc")"
  container="$(printf '%s' "$SNAP" | jq -r --arg s "$svc" '[.[] | select(.Service == $s)] | first | .Name // ""' 2>/dev/null)"
  cid="$(nexus_compose ps -a -q "$svc" 2>/dev/null | head -1)"
  if [ -n "$cid" ]; then
    status="$(docker inspect "$cid" 2>/dev/null | jq -r '.[0].State.Health.Status // "none"' 2>/dev/null)"
    streak="$(docker inspect "$cid" 2>/dev/null | jq -r '.[0].State.Health.FailingStreak // 0' 2>/dev/null)"
    last_output="$(docker inspect "$cid" 2>/dev/null | jq -r '.[0].State.Health.Log // [] | last | .Output // ""' 2>/dev/null | tr '\n' ' ' | cut -c1-300)"
  fi

  printf '\n  container    %s (service %s)\n' "${container:-<not created>}" "$svc" >&2
  if [ -n "$hc" ]; then
    printf '  healthcheck  %s\n' "$hc" >&2
  else
    printf '  healthcheck  none declared in compose; the image healthcheck applies\n' >&2
  fi
  printf '  state        %s\n' "$detail" >&2
  [ -n "${status:-}" ] && [ "$status" != "none" ] && printf '  health       %s, failing streak %s\n' "$status" "${streak:-0}" >&2
  [ -n "${last_output:-}" ] && printf '  last output  %s\n' "$last_output" >&2
  case "$kind" in
    crash) printf '  verdict      the process did not stay up: this is the crash loop, not a slow start\n' >&2 ;;
    healthcheck) printf '  verdict      the process is up but its healthcheck never passed\n' >&2 ;;
    starting) printf '  verdict      the healthcheck was still running when the gate ran out of time\n' >&2 ;;
    *) printf '  verdict      the container was never created, so a dependency it waits on never became healthy\n' >&2 ;;
  esac
  printf '  last logs:\n' >&2
  nexus_compose logs --tail=25 "$svc" 2>&1 | sed 's/^/    /' >&2 || true
}

# The not-ready list arrives in compose service order, which is alphabetical.
# Alphabetical is not the order an operator should read it in: a service whose
# healthcheck is still running is a wait, and a service that crashed or whose
# healthcheck failed for good is the reason this run is red. Fatal kinds print
# first, then the rest, each group keeping the order it arrived in. Nothing about
# the pass/fail rule changes; this decides which sentence the red leads with.
ordered_problems() {
  printf '%s\n' "$PROBLEMS" | sed 's/^ *//' | awk -F'|' '
    NF < 2 { next }
    $2 == "crash" || $2 == "healthcheck" { fatal[++nf] = $0; next }
    { slow[++ns] = $0 }
    END { for (i = 1; i <= nf; i++) print fatal[i]
          for (i = 1; i <= ns; i++) print slow[i] }'
}

# ─── 9a. state for the record, while the stack still exists ─────────────────
# These dumps belong here rather than in a workflow step. The EXIT trap removes
# the project, so a later step finds no containers and compose answers "service
# kafka is not running"; and they must go through nexus_compose, which carries
# the generated env file, because a bare `docker compose` re-renders the project
# without it and emits a wall of "variable is not set" warnings where the log
# should be. Both mistakes were made once, on 2026-12-12, and produced an
# artifact that uploaded successfully and contained nothing.
dump_state() {
  local dir="$REPO_ROOT/.gate-logs"
  mkdir -p "$dir"
  {
    printf 'service\tcontainer\trestarts\tcreated\tstate\thealth\texit\n'
    local ids
    ids="$(nexus_compose ps -a -q 2>/dev/null)"
    if [ -n "$ids" ]; then
      # shellcheck disable=SC2086
      docker inspect $ids 2>/dev/null | jq -r '.[] | [
          (.Config.Labels["com.docker.compose.service"] // "?"),
          .Name,
          (.RestartCount // 0),
          (.Created // "?"),
          (.State.Status // "?"),
          (.State.Health.Status // "-"),
          (.State.ExitCode // 0)
        ] | @tsv' 2>/dev/null || true
    fi
  } > "$dir/restarts.txt" 2>&1 || true

  {
    echo "== broker log, tail 200 =="
    nexus_compose logs --tail=200 kafka 2>&1 || true
    echo
    echo "== topics: partitions, leaders, replicas =="
    nexus_compose exec -T kafka kafka-topics --bootstrap-server localhost:9092 --describe 2>&1 || true
    echo
    echo "== consumer offsets topic =="
    nexus_compose exec -T kafka kafka-topics --bootstrap-server localhost:9092 --describe --topic __consumer_offsets 2>&1 || true
    echo
    echo "== effective broker config, entity-type brokers =="
    nexus_compose exec -T kafka kafka-configs --bootstrap-server localhost:9092 \
      --entity-type brokers --entity-name 1 --describe --all 2>&1 || true
    echo
    echo "== zookeeper: registered brokers =="
    nexus_compose exec -T zookeeper zookeeper-shell localhost:2181 ls /brokers/ids 2>&1 || true
    echo
    echo "== zookeeper: controller =="
    nexus_compose exec -T zookeeper zookeeper-shell localhost:2181 get /controller 2>&1 || true
    echo
    echo "== kafka environment as configured =="
    nexus_compose exec -T kafka printenv 2>/dev/null \
      | grep -E 'KAFKA_(BROKER_ID|OFFSETS_TOPIC|TRANSACTION_STATE|DEFAULT_REPLICATION|NUM_PARTITIONS|MIN_INSYNC|AUTO_CREATE|UNCLEAN)' 2>&1 || true
  } > "$dir/kafka.txt" 2>&1 || true
}
if [ "$FATAL" -ne 1 ] && [ "$ELAPSED" -ge "$TIMEOUT" ]; then
  ceiling_count="$(printf '%s' "$PROBLEMS" | grep -c '|' || true)"
  log "the watch reached its ${TIMEOUT}s ceiling with ${ceiling_count:-0} service(s) not ready; the verdict below is the state it saw then, and every call it makes is bounded so it cannot overrun this line by more than its own bound"
fi

bounded 45 "state dump" dump_state

ORDERED="$(ordered_problems)"
step "cold start FAILED after ${ELAPSED}s"
printf 'not ready:\n' >&2
printf '%s\n' "$ORDERED" | sed 's/^/       /' >&2
printf '\n' >&2
printf '%s\n' "$ORDERED" | sed -n 's/^\([a-z0-9-]*\)|\([a-z]*\)|.*$/\1 \2/p' | head -5 | while read -r svc kind; do
  detail="$(printf '%s\n' "$ORDERED" | sed -n "s/^$svc|$kind|//p" | head -1)"
  printf '=== %s ===\n' "$svc" >&2
  bounded 12 "diagnosis of $svc" diagnose_service "$svc" "$kind" "$detail"
  printf '\n' >&2
done

# The headline names a fatal entry when there is one: that container is why this
# run is red, and naming one that was merely slow sends the reader to the wrong
# log. With nothing fatal, the first entry is the honest answer.
FIRST_SVC="$(printf '%s\n' "$ORDERED" | sed -n 's/^\([a-z0-9-]*\)|.*/\1/p' | head -1)"
FIRST_HC="$(healthcheck_of "${FIRST_SVC:-}")"
fail "cold start: ${FIRST_SVC:-?} never reached its healthcheck${FIRST_HC:+ ($FIRST_HC)}"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    printf '## Cold start failed\n\n'
    printf 'Project `%s`, tag `%s`: %s after %ss.\n\n' \
      "$PROJECT" "$IMAGE_TAG" \
      "$( [ "$FATAL" -eq 1 ] && echo 'failed fast' || echo 'timed out' )" "$ELAPSED"
    printf '| service | why | healthcheck |\n| --- | --- | --- |\n'
    printf '%s\n' "$ORDERED" \
      | sed -n 's/^\([a-z0-9-]*\)|\([a-z]*\)|\(.*\)$/\1\t\3/p' \
      | while IFS="$(printf '\t')" read -r s d; do
          printf '| `%s` | %s | `%s` |\n' "$s" "$d" "$(healthcheck_of "$s")"
        done
  } >> "$GITHUB_STEP_SUMMARY"
fi

exit 1
