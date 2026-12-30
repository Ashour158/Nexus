#!/usr/bin/env bash
# Nexus production preflight — readiness check that leaves the host as it found it.
#
# Every check here is safe to run against a live host: it reads git, the
# registry, the running containers and the database, and changes nothing that
# outlives the run. One check is not strictly read-only: check_edge_config runs
# `caddy validate` in a throwaway container (`run --rm --no-deps`) because a
# Caddyfile that does not parse cannot be checked any other way. The container is
# removed before the check returns, and nothing it touches is persistent.
#
#   scripts/prod/preflight.sh                 # full check for a deploy
#   scripts/prod/preflight.sh --tag <sha>     # check a specific image tag
#   scripts/prod/preflight.sh --images build  # check a build-on-host deploy
#
# Exit codes: 0 all required checks pass, 1 at least one required check failed.
# Warnings never fail the run.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

TAG=""
IMAGES="registry"
MIN_FREE_GB="${MIN_FREE_GB:-10}"
FAILURES=0
WARNINGS=0
SKIPPED=0
FAILED_NAMES=""

usage() {
  sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tag) TAG="${2:-}"; shift 2 ;;
    --images) IMAGES="${2:-}"; shift 2 ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    --min-free-gb) MIN_FREE_GB="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

case "$IMAGES" in
  registry|build) ;;
  *) die "--images must be 'registry' or 'build'" ;;
esac

mark_fail() { FAILURES=$((FAILURES + 1)); FAILED_NAMES="$FAILED_NAMES
  - $1"; fail "$1"; }
mark_warn() { WARNINGS=$((WARNINGS + 1)); warn "$1"; }
mark_skip() { SKIPPED=$((SKIPPED + 1)); log "  skip  $1"; }

# ─── 1. Host runtime ─────────────────────────────────────────────────────────
check_host() {
  step "host runtime"
  if ! command -v docker >/dev/null 2>&1; then
    mark_fail "docker is not installed on this host"
    return
  fi
  if ! docker info >/dev/null 2>&1; then
    mark_fail "docker daemon is not reachable (is the daemon running, and are you root or in the docker group?)"
    return
  fi
  ok "docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?')"

  if ! docker compose version >/dev/null 2>&1; then
    mark_fail "docker compose v2 plugin is missing ('docker compose version' failed)"
    return
  fi
  local cv
  cv="$(docker compose version --short 2>/dev/null || echo 0)"
  ok "docker compose $cv"
  # --wait/--wait-timeout need compose >= 2.17; ps --format json needs >= 2.20.
  local major minor
  major="${cv%%.*}"; minor="$(printf '%s' "$cv" | cut -d. -f2)"
  if [ "${major:-0}" -lt 2 ] || { [ "${major:-0}" -eq 2 ] && [ "${minor:-0}" -lt 20 ]; }; then
    mark_fail "docker compose $cv is too old; 2.20+ is required for 'ps --format json' and 'up --wait'"
  fi

  for c in curl git awk sed jq flock; do
    command -v "$c" >/dev/null 2>&1 || mark_fail "required host command missing: $c"
  done

  # Disk and inodes on the docker data root, not just /.
  local docker_root free_gb free_inode_pct
  docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /)"
  free_gb="$(df -Pk "$docker_root" 2>/dev/null | awk 'NR==2 {printf "%d", $4/1024/1024}')"
  free_inode_pct="$(df -Pi "$docker_root" 2>/dev/null | awk 'NR==2 {gsub("%","",$5); print 100-$5}')"
  if [ -z "$free_gb" ]; then
    mark_warn "could not read free space on $docker_root"
  elif [ "$free_gb" -lt "$MIN_FREE_GB" ]; then
    mark_fail "only ${free_gb}GB free on $docker_root; a deploy needs at least ${MIN_FREE_GB}GB for image pulls and migration snapshots"
  else
    ok "${free_gb}GB free on $docker_root, ${free_inode_pct}% inodes free"
  fi
  if [ -n "$free_inode_pct" ] && [ "$free_inode_pct" -lt 5 ]; then
    mark_fail "only ${free_inode_pct}% inodes free on $docker_root; image pulls will fail"
  fi
}

# ─── 2. Repository state ────────────────────────────────────────────────────
check_repo() {
  step "repository"
  if ! git rev-parse --git-dir >/dev/null 2>&1; then
    mark_fail "not inside a git clone; run this from a clone of the Nexus repository"
    return
  fi
  local head branch
  head="$(git rev-parse HEAD)"
  branch="$(git rev-parse --abbrev-ref HEAD)"
  ok "HEAD ${head:0:12} on ${branch}"
  [ -n "$TAG" ] || TAG="$head"

  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    mark_warn "working tree has uncommitted changes; the deployed image tag will not match the tree you are looking at"
  fi

  for f in docker-compose.yml docker-compose.prod.yml scripts/migrate-all.sh; do
    [ -f "$f" ] || mark_fail "expected file missing: $f"
  done

  # A tracked .env is the failure mode SECRETS.md exists to prevent: the deploy
  # reuses this checkout and never moves it, but a rollback does `git reset
  # --hard` to the recorded commit, which would clobber or resurrect it.
  if git ls-files --error-unmatch .env >/dev/null 2>&1; then
    mark_fail ".env is tracked by git; secrets must never be committed (git rm --cached .env)"
  fi
  local tracked_plaintext
  tracked_plaintext="$(git ls-files 'secrets/*' | grep -vE '\.example$|\.sops\.env$' || true)"
  if [ -n "$tracked_plaintext" ]; then
    mark_fail "plaintext secret files are tracked by git: $(printf '%s' "$tracked_plaintext" | tr '\n' ' ')"
  fi
  ok "no tracked plaintext secrets"

  if ! git ls-files --error-unmatch secrets/prod.env.sops.env >/dev/null 2>&1; then
    mark_warn "secrets/prod.env.sops.env is not committed; the encrypted bundle that lets you rebuild /etc/nexus/prod.env on a fresh host is not in the repo"
  fi
}

# ─── 3. Runtime dotenv ──────────────────────────────────────────────────────
check_env_file() {
  step "runtime dotenv ($NEXUS_ENV_FILE)"
  case "$NEXUS_ENV_FILE" in
    /*) ;;
    *) mark_fail "NEXUS_ENV_FILE must be an absolute path, got: $NEXUS_ENV_FILE"; return ;;
  esac
  local root
  root="$(nexus_repo_root)"
  case "$(readlink -f "$NEXUS_ENV_FILE" 2>/dev/null || printf '%s' "$NEXUS_ENV_FILE")" in
    "$root"/*) mark_fail "runtime dotenv lives inside the repository; the rollback's git reset would clobber it. Move it to /etc/nexus/prod.env"; return ;;
  esac
  if [ ! -f "$NEXUS_ENV_FILE" ]; then
    mark_fail "runtime dotenv missing: $NEXUS_ENV_FILE
       create it with: sudo scripts/prod/secrets-init.sh
       or decrypt it with: sudo scripts/sops-decrypt.sh secrets/prod.env.sops.env $NEXUS_ENV_FILE"
    return
  fi
  ok "exists"

  local mode
  mode="$(stat -c '%a' "$NEXUS_ENV_FILE" 2>/dev/null || echo '?')"
  case "$mode" in
    600|400) ok "mode $mode (owner-only)" ;;
    *) mark_fail "mode is $mode; secrets must be owner-only (chmod 600 $NEXUS_ENV_FILE)" ;;
  esac

  if [ "$(id -u)" -ne 0 ] && [ "$(stat -c '%U' "$NEXUS_ENV_FILE")" != "$(id -un)" ]; then
    mark_warn "runtime dotenv is owned by $(stat -c '%U' "$NEXUS_ENV_FILE"), you are $(id -un); the deploy must be run by the owning user or root"
  fi

  # CRLF line endings silently corrupt every value they touch.
  if grep -q $'\r' "$NEXUS_ENV_FILE" 2>/dev/null; then
    mark_fail "runtime dotenv contains CRLF line endings; convert it with dos2unix or sed -i 's/\r$//'"
  fi

  # Duplicate keys: compose takes the last one, humans read the first one.
  local dups
  dups="$(grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$NEXUS_ENV_FILE" 2>/dev/null | tr -d '=' | sort | uniq -d | tr '\n' ' ')"
  if [ -n "$dups" ]; then
    mark_warn "duplicate keys in runtime dotenv (last value wins): $dups"
  fi

  local empty
  empty="$(grep -cE '^[A-Za-z_][A-Za-z0-9_]*=$' "$NEXUS_ENV_FILE" 2>/dev/null || true)"
  [ "${empty:-0}" -eq 0 ] || mark_warn "$empty key(s) in the runtime dotenv have empty values"

  # The credentials the stack cannot start without. Placeholders here are the
  # difference between a deploy that works and one that boots with 'nexus' as
  # the database password.
  local critical="POSTGRES_PASSWORD POSTGRES_APP_PASSWORD REDIS_PASSWORD MINIO_ROOT_PASSWORD JWT_SECRET INTERNAL_SERVICE_TOKEN ENCRYPTION_MASTER_KEY KEYCLOAK_ADMIN_PASSWORD MEILI_MASTER_KEY"
  local name value bad=""
  for name in $critical; do
    value="$(dotenv_value "$name" "$NEXUS_ENV_FILE")"
    if is_placeholder "$value"; then
      bad="$bad $name"
    fi
  done
  if [ -n "$bad" ]; then
    mark_fail "runtime dotenv has missing or placeholder values for:$bad"
  else
    ok "all critical secrets present and non-placeholder"
  fi

  # Compose gives the dedicated key precedence. Preserve legacy 32-byte keys.
  local integration_key
  integration_key="$(dotenv_value INTEGRATION_ENCRYPTION_KEY "$NEXUS_ENV_FILE")"
  if [ -z "$integration_key" ]; then
    integration_key="$(dotenv_value ENCRYPTION_MASTER_KEY "$NEXUS_ENV_FILE")"
  fi
  if ! valid_integration_key "$integration_key"; then
    mark_fail "INTEGRATION_ENCRYPTION_KEY must be 32 UTF-8 bytes, 64 hex characters or 32 bytes encoded as base64. Restore the existing key for encrypted installations."
  fi

  # Every service that ships committed migrations needs its datasource URL
  # here. Without it the migrate step fails after the pre-deploy snapshot has
  # already run; catching it in preflight keeps a broken config from touching
  # the host at all.
  #
  # The list comes from nexus_migration_service_vars, the same one migrate.sh
  # walks, so this check cannot demand a URL for a database the deploy does not
  # create. It used to walk every services/ directory with migrations, which
  # counted the three decommissioned ones and asked for 33 URLs for 30 services.
  local svc var missing_ds="" ds_count=0
  while read -r svc var; do
    [ -n "$svc" ] || continue
    ds_count=$((ds_count + 1))
    if is_placeholder "$(dotenv_value "$var" "$NEXUS_ENV_FILE")"; then
      missing_ds="$missing_ds $svc:$var"
    fi
  done < <(nexus_migration_service_vars "$root")
  if [ -n "$missing_ds" ]; then
    mark_fail "runtime dotenv has no datasource URL for:$missing_ds
       every service in the stack that has committed migrations needs its <SERVICE>_DATABASE_URL; scripts/prod/secrets-init.sh writes them all"
  elif [ "$ds_count" -eq 0 ]; then
    mark_fail "resolved no migration services from the tree, so this check proved nothing; the migration manifest and services/ disagree"
  else
    ok "every migration service has a datasource URL ($ds_count services)"
  fi

  # Row-level security only applies to a non-owner. If the services still
  # connect as the owning role, every tenant policy is decorative.
  local owner_user owner_hits
  owner_user="$(dotenv_value POSTGRES_USER "$NEXUS_ENV_FILE")"; owner_user="${owner_user:-nexus}"
  # Count only datasource assignments (KEY: postgresql://...), never healthcheck
  # command lines, which legitimately talk to pgbouncer as the owner.
  owner_hits="$(nexus_compose config 2>/dev/null | grep -E '^[[:space:]]*[A-Z0-9_]*DATABASE_URL:' | grep -cE "postgresql://${owner_user}:")"
  if [ "${owner_hits:-0}" -gt 1 ]; then
    mark_fail "$owner_hits connection URLs still use the owning role '$owner_user'; only pgbouncer's own upstream URL may. Services must connect as POSTGRES_APP_USER or row-level security is bypassed"
  elif [ "${owner_hits:-0}" -eq 1 ]; then
    ok "only pgbouncer connects upstream as '$owner_user'; services use the app role"
  fi

  # The application role is the only role the services use, so a deploy that
  # cannot create it cannot serve. These are the static halves of that check; the
  # live half - the role exists, can log in, owns nothing - is asserted by
  # scripts/prod/verify-rls-posture.sh after migrations, where it can be true.
  local app_user app_pw posture
  app_user="$(dotenv_value POSTGRES_APP_USER "$NEXUS_ENV_FILE")"; app_user="${app_user:-nexus_app}"
  app_pw="$(dotenv_value POSTGRES_APP_PASSWORD "$NEXUS_ENV_FILE")"
  if [ "$app_user" = "$owner_user" ]; then
    mark_fail "POSTGRES_APP_USER is the owning role '$owner_user'; the services would run as a SUPERUSER and no tenant policy could ever bind them"
  else
    ok "services authenticate as the non-owner role '$app_user'"
  fi
  if is_placeholder "$app_pw"; then
    mark_fail "POSTGRES_APP_PASSWORD is not set; every service authenticates as $app_user and would have no usable password"
  fi
  # Three different operator mistakes, three different messages. An unset
  # posture used to be read as 'off' and warned about, which meant a host built
  # by a generator that never wrote the key reached the posture gate with no
  # indication that the launch posture had never been chosen.
  posture="$(dotenv_value NEXUS_RLS_POSTURE "$NEXUS_ENV_FILE")"
  case "$posture" in
    "")
      mark_fail "NEXUS_RLS_POSTURE is not set in $NEXUS_ENV_FILE, so this host has no declared tenant-isolation posture. The launch requires 'policies': every table with a tenantId column gets a tenant policy and the non-owner application role is bound by it, which is the only posture in which the database enforces tenant isolation. Use 'enforced' to extend the same policies to the table owner as well. 'role-only' creates the application role and installs no policies, and 'off' installs nothing at all."
      ;;
    off)
      mark_fail "tenant isolation posture is 'off' (NEXUS_RLS_POSTURE), which installs no policies and does not create $app_user: the deploy stops at the posture gate, and a stack that did start would enforce nothing in the database. The launch requires 'policies'. If this is deliberate, say so by choosing 'role-only' for a throwaway host; 'off' is not a posture this launch can deploy at."
      ;;
    role-only)
      # role-only also kills the five cross-tenant sweeps that run as the sweeper
      # role: their per-table grants
      # live in INSTALL_COMMON, which this posture does not install, so each sweep
      # fails has_table_privilege at startup and only logs it. That makes it a
      # refusal, not a warning. The one exception is a disposable host, and it has
      # to be said out loud rather than inferred.
      if [ "${NEXUS_ALLOW_ROLE_ONLY:-0}" = "1" ]; then
        mark_warn "tenant isolation posture is 'role-only' (NEXUS_RLS_POSTURE) and NEXUS_ALLOW_ROLE_ONLY=1 says this host is disposable: $app_user is created, no policies are installed, and none of the five cross-tenant sweeps that run as the sweeper role will start, because their per-table grants live in INSTALL_COMMON, which this posture does not install. Do not use this posture for the launch."
      else
        mark_fail "tenant isolation posture is 'role-only' (NEXUS_RLS_POSTURE): $app_user is created and no policies are installed, and the five cross-tenant sweeps that run as the sweeper role cannot start at all, because the per-table sweeper grants live in INSTALL_COMMON, which this posture does not install. The launch requires 'policies'. A disposable host can opt in explicitly with NEXUS_ALLOW_ROLE_ONLY=1."
      fi
      ;;
    policies|enforced)
      ok "tenant isolation posture: $posture (NEXUS_RLS_POSTURE)"
      ;;
    *)
      mark_fail "NEXUS_RLS_POSTURE=$posture is not one of: off, role-only, policies, enforced"
      ;;
  esac

  # outbox-relay reads every tenant's outbox in one pass, so it runs as its own
  # role and is allowed across tenants by a policy bound to that role. Two
  # checks, and the second is the one that matters: a role with cross-tenant
  # access that a second process can use is not a boundary at all. So the relay
  # URL must appear exactly once, in outbox-relay, and no service URL may name
  # the relay role.
  local relay_user relay_pw app_user relay_map relay_urls relay_other
  relay_user="$(dotenv_value POSTGRES_RELAY_USER "$NEXUS_ENV_FILE")"; relay_user="${relay_user:-nexus_relay}"
  app_user="$(dotenv_value POSTGRES_APP_USER "$NEXUS_ENV_FILE")"; app_user="${app_user:-nexus_app}"
  relay_pw="$(dotenv_value POSTGRES_RELAY_PASSWORD "$NEXUS_ENV_FILE")"
  if is_placeholder "$relay_pw"; then
    mark_fail "POSTGRES_RELAY_PASSWORD is missing or a placeholder: the relay cannot authenticate, and every outbox event stops"
  fi
  if [ "$relay_user" = "$owner_user" ] || [ "$relay_user" = "$app_user" ]; then
    mark_fail "POSTGRES_RELAY_USER is '$relay_user', which is the owner or the application role; the relay needs its own identity or the check below cannot tell a relay URL from a service URL"
  fi
  relay_map="$(nexus_compose config 2>/dev/null | awk -v u="postgresql://${relay_user}:" '
    /^  [A-Za-z0-9_.-]+:/ { svc = $1; sub(/:$/, "", svc) }
    /DATABASE_URL:/ && index($0, u) { printf "%s %s\n", svc, $1 }
  ')"
  relay_urls="$(printf '%s\n' "$relay_map" | grep -c '^outbox-relay ' || true)"
  relay_other="$(printf '%s\n' "$relay_map" | grep -v '^outbox-relay ' | grep -v '^$' | tr '\n' ' ' || true)"
  if [ "${relay_urls:-0}" -eq 0 ]; then
    mark_fail "no connection string names the relay role '$relay_user'; outbox-relay has no working URL, so nothing is delivered"
  elif [ -n "$relay_other" ]; then
    mark_fail "the relay role '$relay_user' is named by connection strings outside outbox-relay: $relay_other
       that role reads across tenants by policy, so a second process using it has no isolation at all"
  else
    ok "relay role '$relay_user' is used by outbox-relay only ($relay_urls URL(s)); no service URL names it"
  fi

  if [ ! -f "$root/scripts/db/apply-rls.sh" ]; then
    mark_warn "scripts/db/apply-rls.sh is not in the working tree: the deploy cannot create $app_user, so it stops at the posture gate unless NEXUS_ALLOW_MISSING_RLS=1 on a throwaway host"
  fi

  local jwt
  jwt="$(dotenv_value JWT_SECRET "$NEXUS_ENV_FILE")"
  if [ -n "$jwt" ] && [ "${#jwt}" -lt 32 ]; then
    mark_fail "JWT_SECRET is shorter than 32 characters; generate one with: openssl rand -base64 48"
  fi
}

# ─── 4. Compose renders with these values ───────────────────────────────────
check_compose_config() {
  step "compose configuration"
  if [ ! -f "$NEXUS_ENV_FILE" ]; then
    mark_skip "compose render (no runtime dotenv yet)"
    return
  fi
  local out rc
  out="$(nexus_compose config 2>&1 >/dev/null)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    mark_fail "docker compose config failed:
$(printf '%s' "$out" | head -20)"
    return
  fi
  ok "compose config renders"
  # shellcheck source=scripts/prod/crm-capacity.sh
  . "$HERE/crm-capacity.sh"
  crm_capacity || mark_fail "CRM capacity check failed. Verify the rendered CPU limit and available Docker CPUs."

  # compose only warns on unset variables; for the ones that decide whether the
  # stack can start at all, a warning is a failure.
  local critical="POSTGRES_PASSWORD REDIS_PASSWORD MINIO_ROOT_PASSWORD JWT_SECRET INTERNAL_SERVICE_TOKEN ENCRYPTION_MASTER_KEY KEYCLOAK_ADMIN_PASSWORD MEILI_MASTER_KEY IMAGE_TAG"
  local var unset_list=""
  for var in $critical; do
    if grep -q "The \"${var}\" variable is not set" <<< "$out"; then
      unset_list="$unset_list $var"
    fi
  done
  if [ -n "$unset_list" ]; then
    mark_fail "compose reports these variables as unset:$unset_list"
  else
    ok "no critical variable is unset"
  fi

  local other
  other="$(printf '%s' "$out" | grep -oE 'The "[A-Za-z_][A-Za-z0-9_]*" variable is not set' | sed 's/The "//; s/" variable is not set//' | sort -u | tr '\n' ' ')"
  if [ -n "$other" ]; then
    mark_warn "optional variables unset (compose falls back to defaults): $other"
  fi
}

# ─── 5. Image availability ──────────────────────────────────────────────────
# A deploy that starts pulling and only then discovers image 31 of 34 does not
# exist leaves the host half-way through a release.
check_images() {
  step "images (mode: $IMAGES, tag: ${TAG:-unset})"
  if [ "$IMAGES" = "build" ]; then
    local missing="" ctx
    while IFS= read -r ctx; do
      [ -n "$ctx" ] || continue
      [ -f "$ctx/Dockerfile" ] || missing="$missing $ctx/Dockerfile"
    done < <(nexus_compose config 2>/dev/null | awk '/^  [a-z0-9-]+:$/{svc=$1} /dockerfile:/{gsub(/"/,"",$2); print $2}' | sed 's#^\./##' | sort -u)
    if [ -n "$missing" ]; then
      mark_fail "build mode: Dockerfile missing for:$missing"
    else
      ok "every service in the rendered stack has a Dockerfile to build"
    fi
    return
  fi

  [ -n "$TAG" ] || { mark_fail "no image tag to check"; return; }
  assert_safe_tag "$TAG" 2>/dev/null || { mark_fail "unsafe image tag: $TAG"; return; }
  # assert_safe_tag only rejects characters, so a short sha passes it and then
  # 404s on every image. That failure reads as "CI has not built this commit yet"
  # or "the host is not logged in", which sends an operator to look at CI and at
  # the registry login while the mistake is the eight characters they typed.
  # CI tags every image with the full 40-character commit sha; nothing else is
  # in the registry under that tag.
  if ! grep -qE '^[0-9a-f]{40}$' <<< "$TAG"; then
    mark_fail "image tag '$TAG' is not a full 40-character lowercase commit sha (it is ${#TAG} characters). CI tags every image with the full commit sha, so a short sha or a branch name 404s on every image, and that pull failure reads as 'CI has not built this commit' when the mistake is the tag. Pass the full sha: --tag \$(git rev-parse HEAD)"
    return
  fi

  local images missing="" checked=0 first_err=""
  images="$(nexus_compose config 2>/dev/null \
    | awk '/image:/{gsub(/"/,"",$2); print $2}' \
    | grep -E "/(nexus-[a-z0-9-]+):" | sort -u)"
  if [ -z "$images" ]; then
    mark_fail "could not read any Nexus image reference from the rendered compose config"
    return
  fi
  local img
  while IFS= read -r img; do
    [ -n "$img" ] || continue
    checked=$((checked + 1))
    if ! docker manifest inspect "$img" >/dev/null 2>&1; then
      missing="$missing
       $img"
      [ -n "$first_err" ] || first_err="$(docker manifest inspect "$img" 2>&1 | head -2 | tr '\n' ' ')"
    fi
  done <<< "$images"

  if [ -n "$missing" ]; then
    mark_fail "these images are not pullable from the registry:$missing
       either CI has not built this commit yet, or the host is not logged in
       (docker login ghcr.io), or those services should not be part of this deploy.
       Fall back to a build-on-host deploy with: --images build
       registry said: ${first_err}"
  else
    ok "all $checked images resolve in the registry"
  fi
}

# ─── 6. Database readiness ──────────────────────────────────────────────────
# Services crash-loop when their database does not exist. This compares the
# databases compose actually connects to against what the server has.
check_database() {
  step "database"
  local psql_cmd=()
  if command -v psql >/dev/null 2>&1 && [ -n "${PGHOST:-}" ]; then
    psql_cmd=(psql -X -q -A -t)
  else
    # Single-host topology: query through the running postgres container.
    running_services="$(nexus_compose ps --status running --services 2>/dev/null)"
    if ! grep -qx 'postgres' <<< "$running_services"; then
      mark_skip "database (postgres container not running yet — first deploy?)"
      return
    fi
    if [ "$NEXUS_TARGET_BACKUP_MODE" = "tcp" ] && [ -n "${PGHOST:-}" ]; then
      psql_cmd=(psql -X -q -A -t)
    else
      # shellcheck disable=SC2207
      psql_cmd=(docker compose "${NEXUS_TARGET_COMPOSE_FILES[@]}" --env-file "$NEXUS_ENV_FILE" --profile "$NEXUS_COMPOSE_PROFILE" exec -T postgres psql -U nexus -A -t)
    fi
  fi

  local dbs
  dbs="$("${psql_cmd[@]}" -d postgres -c "select datname from pg_database where not datistemplate and datallowconn order by 1" 2>/dev/null)"
  if [ -z "$dbs" ]; then
    mark_fail "could not list databases (psql failed); migrations and every service would fail"
    return
  fi
  ok "$(printf '%s\n' "$dbs" | grep -c .) databases present"

  # Databases referenced by the rendered compose config.
  local wanted missing=""
  wanted="$(nexus_compose config 2>/dev/null \
    | grep -oE 'postgresql://[^"[:space:]]+' \
    | sed -E 's#.*@[^/]*/([A-Za-z0-9_]+).*#\1#' \
    | grep -E '^nexus' | sort -u)"
  local db
  for db in $wanted; do
    grep -qx -- "$db" <<< "$dbs" || missing="$missing $db"
  done
  if [ -n "$missing" ]; then
    mark_fail "databases referenced by compose do not exist on the server:$missing
       create them with: docker compose exec -T postgres psql -U nexus -f /dev/stdin < scripts/create-missing-dbs.sql
       (or let the deploy do it: scripts/prod/deploy.sh creates missing databases in the migration step)"
  else
    ok "every database referenced by compose exists"
  fi

  # The sweeper's grants, in the words the Cold start gate's sweeper step uses.
  # Under policies and enforced those grants are installed by INSTALL_COMMON, so
  # preflight reports the state it finds rather than refusing it: this runs before
  # the posture step, and on a fresh host, or a host moving up from role-only,
  # "no grants yet" is exactly what the deploy is about to fix. The refusal lives
  # in scripts/prod/verify-rls-posture.sh, after the install and before the stack
  # starts, so a deploy cannot be blocked by the condition it is about to repair
  # and cannot pass with the condition still in place.
  local sweeper_posture sweeper_report sweeper_role sweeper_grants
  sweeper_posture="$(dotenv_value NEXUS_RLS_POSTURE "$NEXUS_ENV_FILE")"
  case "$sweeper_posture" in
    policies|enforced)
      for db in $wanted; do
        grep -qx -- "$db" <<< "$dbs" || continue
        sweeper_report="$("${psql_cmd[@]}" -F'|' -d "$db" -c "
          SELECT (SELECT count(*) FROM pg_roles WHERE rolname = 'nexus_sweeper'),
                 (SELECT count(*) FROM information_schema.role_table_grants
                   WHERE grantee = 'nexus_sweeper' AND table_schema = 'public')
        " 2>/dev/null)"
        sweeper_role="${sweeper_report%%|*}"
        sweeper_grants="${sweeper_report#*|}"
        if [ -z "$sweeper_report" ] || [ -z "$sweeper_role" ]; then
          mark_warn "could not read the sweeper's grants on $db (psql failed); if they are missing the five cross-tenant sweeps do not start"
        elif [ "${sweeper_role:-0}" -eq 0 ]; then
          mark_warn "nexus_sweeper does not exist on $db yet: the posture step below creates it, and scripts/prod/verify-rls-posture.sh fails the deploy if it still holds no table privileges afterwards, because every cross-tenant sweep would then print its not-started line instead of its '<service> started (sweeper role verified)' line, which is what the Cold start gate's sweeper step expects at posture $sweeper_posture"
        elif [ "${sweeper_grants:-0}" -eq 0 ]; then
          mark_warn "nexus_sweeper holds no table privileges on $db yet: the posture step below installs them, and scripts/prod/verify-rls-posture.sh fails the deploy if it still holds none afterwards, because each of the five cross-tenant sweeps asserts those privileges at startup and would print its not-started line (for example 'Blueprint SLA poller NOT started: no cross-tenant access') instead of '<service> started (sweeper role verified)'"
        else
          ok "nexus_sweeper holds $sweeper_grants table privilege(s) on $db"
        fi
      done
      ;;
  esac
}

# ─── 7. Release state ───────────────────────────────────────────────────────
check_release_state() {
  step "release state"
  local state_file="${NEXUS_STATE_FILE:-.nexus-last-good}"
  if [ -f "$state_file" ]; then
    local tag commit
    tag="$(sed -n 's/^IMAGE_TAG=//p' "$state_file" | head -n1)"
    commit="$(sed -n 's/^COMMIT=//p' "$state_file" | head -n1)"
    ok "last known-good release: ${tag:-<none>} (${commit:-<none>})"
  else
    mark_warn "no known-good release recorded yet ($state_file). The first deploy records one; until then rollback has nothing to return to."
  fi

  local running
  running="$(nexus_compose ps --status running --services 2>/dev/null | grep -c . || true)"
  ok "$running service(s) currently running"
}

# ─── 8. Backup freshness ────────────────────────────────────────────────────
check_backup() {
  step "backup freshness"
  # The dotenv declares where backups live on this host; the environment is the
  # fallback, not the other way round. See the variable audit in the PR that added
  # this: a value in the dotenv that the script reads from somewhere else is the
  # defect class this deploy path kept producing.
  local dir
  dir="$(dotenv_value BACKUP_LOCAL_DIR "$NEXUS_ENV_FILE" 2>/dev/null || true)"
  dir="${dir:-${BACKUP_LOCAL_DIR:-/var/backups/nexus}}"
  local newest
  newest="$(find "$dir" -maxdepth 1 -name 'nexus-backup-*.tar.age' -type f -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1)"
  if [ -z "$newest" ]; then
    mark_warn "no encrypted backup artifact found in $dir; run scripts/nexus-backup.sh and install the timer before go-live"
    return
  fi
  local age_h
  age_h=$(( ( $(date +%s) - ${newest%% *} ) / 3600 ))
  if [ "$age_h" -gt 48 ]; then
    mark_fail "newest backup artifact is ${age_h}h old ($(printf '%s' "$newest" | cut -d' ' -f2-)); backups are not running"
  elif [ "$age_h" -gt 26 ]; then
    mark_warn "newest backup artifact is ${age_h}h old; the nightly timer may be failing"
  else
    ok "newest backup artifact is ${age_h}h old"
  fi
}

# ─── 8b. Alert routing ──────────────────────────────────────────────────────
check_alert_routing() {
  step "alert routing"
  local rendered="${NEXUS_ALERTMANAGER_CONFIG:-/etc/nexus/alertmanager.yml}"
  if [ -f "$rendered" ]; then
    ok "resolved Alertmanager config present: $rendered"
    return
  fi
  if [ -n "${ALERT_WEBHOOK_URL:-}" ]; then
    mark_warn "Alertmanager config is not rendered yet; run scripts/prod/render-alertmanager.sh (the deploy does this automatically)"
  else
    mark_warn "no ALERT_WEBHOOK_URL and no rendered Alertmanager config: alerts will be generated and delivered nowhere"
  fi
}

# ─── 8c. Tenant isolation posture ───────────────────────────────────────────
check_tenant_isolation_posture() {
  step "tenant isolation posture"
  local posture
  posture="$(dotenv_value NEXUS_RLS_POSTURE "$NEXUS_ENV_FILE")"
  if [ "${NEXUS_APPLY_RLS:-0}" = "1" ]; then
    mark_warn "NEXUS_APPLY_RLS=1: this deploy will install row-level security, but the application does not set app.current_tenant_id yet, so every read will return nothing and every write will be rejected"
    return
  fi
  case "$posture" in
    policies|enforced)
      ok "this deploy installs the tenant policies at posture '$posture' and reconciles the installed catalog against it before the stack starts"
      ;;
    role-only)
      # Refused by the credentials check above, or explicitly allowed there with
      # NEXUS_ALLOW_ROLE_ONLY=1. Repeating it here at a different severity would
      # give one fact two verdicts.
      log "  posture 'role-only': no tenant policies and no cross-tenant sweeps on this release (decided in the tenant isolation posture verdict above)"
      ;;
    *)
      # Unset is reported by the runtime dotenv check above, which fails there
      # with the actionable message; this step does not repeat it at a weaker
      # severity, because two verdicts on one fact is how a reader learns to
      # discount both.
      log "  NEXUS_RLS_POSTURE is ${posture:-unset}; no tenant policies are installed on this release"
      ;;
  esac
  # The mechanism, stated correctly: every service authenticates as the non-owner
  # application role, which is exactly what lets a policy bind it. An earlier
  # version of these lines said the services connect as the owner, a SUPERUSER,
  # which is both wrong and the opposite of the check above that fails the run if
  # any service URL names the owner.
  log "  services connect as the non-owner application role, not the table owner, which is"
  log "  what lets a tenant policy bind them; whether one is installed is the posture above."
}

# ─── 8d. blueprint-service is a hard precondition ───────────────────────────
check_blueprint_dependency() {
  step "blueprint-service dependency"
  configured_services="$(nexus_compose config --services 2>/dev/null)"
  if ! grep -qx 'blueprint-service' <<< "$configured_services"; then
    mark_fail "blueprint-service is not in the prod compose service list. Every deal stage move validates over HTTP against it (deals.service.ts -> blueprint-client.ts): with it down, a won/lost move is always refused and other moves are refused unless a 45s cache positively knows the transition needs no blueprint."
    return
  fi
  ok "blueprint-service is in the stack; every deal stage move depends on it"
}

# ─── 9. Edge ports ──────────────────────────────────────────────────────────
check_ports() {
  step "edge ports"
  command -v ss >/dev/null 2>&1 || { mark_skip "port check (ss not available)"; return; }
  local holders
  holders="$(ss -ltnp 2>/dev/null | awk 'NR>1 {print $4}' | grep -E ':(80|443)$' | sort -u || true)"
  if [ -z "$holders" ]; then
    mark_warn "nothing is listening on 80/443; the public edge (caddy) is not up"
    return
  fi
  ok "80/443 bound by: $(printf '%s' "$holders" | tr '\n' ' ')"
}

# ─── 10. Edge configuration ─────────────────────────────────────────────────
# The Caddyfile is bind-mounted from this checkout, not baked into a release
# image, so it is the one part of the edge a rollback cannot restore: the previous
# image tag comes back with the same file mounted into it. A malformed matcher
# therefore takes the site down and keeps it down across the automatic rollback.
# Validate it here, before anything on the host has changed.
check_edge_config() {
  step "edge configuration"
  local edge="infrastructure/caddy/Caddyfile"
  if [ ! -f "$edge" ]; then
    mark_fail "$edge is missing; the edge would have nothing to load"
    return
  fi
  configured_services="$(nexus_compose config --services 2>/dev/null)"
  if ! grep -qx 'caddy' <<< "$configured_services"; then
    mark_skip "edge configuration (this target runs no caddy service)"
    return
  fi
  local out
  if out="$(nexus_compose run --rm --no-deps --entrypoint caddy caddy \
      validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)"; then
    ok "the Caddyfile validates"
  else
    mark_fail "the Caddyfile does not validate. It is mounted from this checkout, so rolling back the image would bring the same broken file back with it: fix the file before starting the stack.
       caddy said: $(printf '%s' "$out" | tail -3 | tr '\n' ' ')"
  fi
}

# ─── main ───────────────────────────────────────────────────────────────────
nexus_cd_repo
nexus_load_runtime_settings
check_host
check_repo
check_env_file
check_compose_config
check_images
check_database
check_release_state
check_backup
check_alert_routing
check_tenant_isolation_posture
check_blueprint_dependency
check_ports
check_edge_config

step "summary"
printf '  target:   %s (%s)\n' "$NEXUS_TARGET_KIND" "$NEXUS_TARGET_DESCRIPTION"
printf '  tag:      %s\n' "${TAG:-unset}"
printf '  images:   %s\n' "$IMAGES"
printf '  env file: %s\n' "$NEXUS_ENV_FILE"
printf '  failures: %s\n' "$FAILURES"
printf '  warnings: %s\n' "$WARNINGS"
printf '  skipped:  %s\n' "$SKIPPED"

if [ "$FAILURES" -gt 0 ]; then
  printf '\npreflight FAILED — a deploy now would not be safe. Fix these first:%s\n' "$FAILED_NAMES" >&2
  exit 1
fi

printf '\npreflight passed. Nothing was changed on this host.\n'
exit 0
