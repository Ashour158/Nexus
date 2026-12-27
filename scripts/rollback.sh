#!/usr/bin/env bash
# Re-exec under bash before anything else. This script sources
# scripts/prod/target.sh, which builds the compose file list as a bash array, and
# `sh scripts/rollback.sh` is how scripts/prod/deploy.sh invokes it.
if [ -z "${BASH_VERSION:-}" ]; then
  exec bash "$0" "$@"
fi
set -eu

# Nexus CRM — rollback the production compose stack to the last release that
# completed smoke testing. Refuses to guess when no known-good state exists.

COMPOSE_DIR="${NEXUS_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}"
STATE_FILE="${NEXUS_STATE_FILE:-$COMPOSE_DIR/.nexus-last-good}"
RELEASES_FILE="${NEXUS_RELEASES_FILE:-$COMPOSE_DIR/releases.log}"

# The runtime dotenv lives outside the repo. Without it compose renders blank
# passwords and the rolled-back stack starts with broken credentials.
ENV_FILE="${NEXUS_ENV_FILE:-/etc/nexus/prod.env}"
ENV_ARG=""
case "$ENV_FILE" in
  *" "*) echo "⚠  ignoring env file with a space in its path: $ENV_FILE" >&2 ;;
  *) [ -f "$ENV_FILE" ] && ENV_ARG="--env-file $ENV_FILE" ;;
esac
PROFILE="${NEXUS_COMPOSE_PROFILE:-prod}"

# The tree half of a rollback lives in one place, so the registry path and the
# build-on-host path cannot drift: see scripts/prod/rollback-tree.sh.
# shellcheck source=scripts/prod/rollback-tree.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/prod/rollback-tree.sh"

cd "$COMPOSE_DIR"

# The compose file set comes from scripts/prod/target.sh, the one place that
# decides what the stack looks like. Hardcoding the two files here meant a
# rollback on a `managed` target started the local Postgres, Redis, Kafka and
# ClickHouse that the deploy deliberately parks, which is a rollback that makes
# the outage worse instead of undoing it.
if [ ! -f "$COMPOSE_DIR/scripts/prod/target.sh" ]; then
  echo "❌ scripts/prod/target.sh is missing; refusing to guess which compose files this target runs." >&2
  exit 1
fi
# shellcheck source=scripts/prod/target.sh
. "$COMPOSE_DIR/scripts/prod/target.sh"

compose() {
  # shellcheck disable=SC2086
  docker compose \
    "${NEXUS_TARGET_COMPOSE_FILES[@]}" \
    $ENV_ARG \
    --profile "$PROFILE" \
    "$@"
}

record_good() {
  tag="${IMAGE_TAG:-}"
  commit="${GIT_SHA:-}"
  built_at="${BUILT_AT:-unknown}"
  registry="${REGISTRY:-ghcr.io}"
  # The dotenv declares the registry owner this host pulls from; reading the
  # environment first meant a rollback could name a different owner than the
  # deploy that recorded it. This script does not source lib.sh, so the value is
  # read here the same way dotenv_value reads it.
  owner="$(sed -n 's/^GHCR_OWNER=//p' "${NEXUS_ENV_FILE:-/etc/nexus/prod.env}" 2>/dev/null | tail -n1)"
  owner="${owner:-${GHCR_OWNER:-nexus-crm}}"
  recorded_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # What the deploy that produced this release actually did. Without these, a
  # release recorded after --skip-migrations was byte-identical, in the file
  # rollback reads, to one whose schema the deploy had brought forward.
  migrations="applied"
  if [ "${SKIP_MIGRATIONS:-0}" = "1" ]; then migrations="skipped"; fi
  # The snapshot outcome comes from the deploy, which parsed it once out of the
  # record the snapshot step wrote - the same object the evidence JSON carries.
  # This used to be derived here instead, from SKIP_BACKUP, defaulting to "taken":
  # a first deploy that found nothing to snapshot recorded "snapshot taken", and
  # the rollback record is what an operator trusts at three in the morning. The
  # fallback stays for a caller that passes neither, and it says it does not know
  # rather than guessing.
  snapshot="${SNAPSHOT_STATUS:-}"
  snapshot_reason="${SNAPSHOT_REASON:-}"
  if [ -z "$snapshot" ]; then
    if [ "${SKIP_BACKUP:-0}" = "1" ]; then snapshot="skipped"; snapshot_reason="--skip-backup"; else snapshot="unknown"; snapshot_reason="the caller passed no snapshot outcome"; fi
  fi

  if [ -z "$tag" ] && [ -z "$commit" ]; then
    echo "❌ Refusing to record a release without IMAGE_TAG or GIT_SHA." >&2
    exit 1
  fi
  case "$tag" in
    *[!A-Za-z0-9._-]*)
      echo "❌ Invalid IMAGE_TAG '$tag'." >&2
      exit 1
      ;;
  esac
  case "$commit" in
    *[!A-Fa-f0-9]*)
      echo "❌ Invalid GIT_SHA '$commit'." >&2
      exit 1
      ;;
  esac
  case "$registry" in
    ''|*[!A-Za-z0-9._:/-]*)
      echo "❌ Invalid REGISTRY '$registry'." >&2
      exit 1
      ;;
  esac
  case "$owner" in
    ''|*[!A-Za-z0-9._/-]*)
      echo "❌ Invalid GHCR_OWNER '$owner'." >&2
      exit 1
      ;;
  esac

  umask 077
  tmp_state="${STATE_FILE}.tmp.$$"
  trap 'rm -f "$tmp_state"' 0 1 2 15
  {
    printf 'IMAGE_TAG=%s\n' "$tag"
    printf 'COMMIT=%s\n' "$commit"
    printf 'BUILT_AT=%s\n' "$built_at"
    printf 'REGISTRY=%s\n' "$registry"
    printf 'GHCR_OWNER=%s\n' "$owner"
    printf 'MIGRATIONS=%s\n' "$migrations"
    printf 'SNAPSHOT=%s\n' "$snapshot"
    printf 'SNAPSHOT_REASON=%s\n' "$snapshot_reason"
    printf 'RECORDED_AT=%s\n' "$recorded_at"
  } > "$tmp_state"
  mv "$tmp_state" "$STATE_FILE"
  trap - 0 1 2 15

  printf '%s\t%s/%s\t%s\t%s\t%s\tmigrations=%s\tsnapshot=%s\n' \
    "$recorded_at" "$registry" "$owner" "$tag" "$commit" "$built_at" "$migrations" "$snapshot" >> "$RELEASES_FILE"
  # In words an operator can act on, not a bare status word: "snapshot taken" and
  # "no snapshot" are the difference between a rollback that can restore data and
  # one that cannot.
  snapshot_words="no snapshot: ${snapshot_reason:-outcome unknown}"
  case "$snapshot" in
    taken)   snapshot_words="snapshot taken" ;;
    skipped) snapshot_words="no snapshot: ${snapshot_reason:-skipped}" ;;
    failed)  snapshot_words="snapshot FAILED: ${snapshot_reason:-no reason recorded}" ;;
  esac
  echo "✅ Recorded known-good deploy $registry/$owner:$tag at $recorded_at (migrations $migrations, $snapshot_words)"
}

if [ "${1:-}" = "record" ]; then
  record_good
  exit 0
fi

if [ ! -f "$STATE_FILE" ]; then
  echo "❌ No known-good deploy recorded at $STATE_FILE." >&2
  echo "   Run './rollback.sh record' after a verified deploy. Refusing to guess." >&2
  exit 1
fi

IMAGE_TAG="$(sed -n 's/^IMAGE_TAG=//p' "$STATE_FILE" | head -n 1)"
COMMIT="$(sed -n 's/^COMMIT=//p' "$STATE_FILE" | head -n 1)"
BUILT_AT="$(sed -n 's/^BUILT_AT=//p' "$STATE_FILE" | head -n 1)"
REGISTRY="$(sed -n 's/^REGISTRY=//p' "$STATE_FILE" | head -n 1)"
GHCR_OWNER="$(sed -n 's/^GHCR_OWNER=//p' "$STATE_FILE" | head -n 1)"
RECORDED_AT="$(sed -n 's/^RECORDED_AT=//p' "$STATE_FILE" | head -n 1)"

REGISTRY="${REGISTRY:-ghcr.io}"
GHCR_OWNER="${GHCR_OWNER:-nexus-crm}"

case "$IMAGE_TAG" in
  *[!A-Za-z0-9._-]*)
    echo "❌ Recorded IMAGE_TAG is invalid. Refusing to proceed." >&2
    exit 1
    ;;
esac
case "$COMMIT" in
  *[!A-Fa-f0-9]*)
    echo "❌ Recorded COMMIT is invalid. Refusing to proceed." >&2
    exit 1
    ;;
esac
case "$REGISTRY" in
  ''|*[!A-Za-z0-9._:/-]*)
    echo "❌ Recorded REGISTRY is invalid. Refusing to proceed." >&2
    exit 1
    ;;
esac
case "$GHCR_OWNER" in
  ''|*[!A-Za-z0-9._/-]*)
    echo "❌ Recorded GHCR_OWNER is invalid. Refusing to proceed." >&2
    exit 1
    ;;
esac

# Never launch an older image without replica support or partially replace
# the shared network namespace. A scale change requires a drained redeploy.
if [[ -f "$ENV_FILE" ]] && grep -q '^NEXUS_CRM_REPLICAS=' "$ENV_FILE"; then
  # shellcheck source=scripts/prod/lib.sh
  . "$COMPOSE_DIR/scripts/prod/lib.sh"
  replicas="$(NEXUS_ENV_FILE="$ENV_FILE" crm_replica_count)"
  if [[ "$replicas" == 3 ]]; then
    if [[ $# -gt 0 || -z "$IMAGE_TAG" || -z "$COMMIT" ]] ||
       ! git cat-file -e "$COMMIT:docker-compose.crm-scale.yml" ||
       ! git grep -q CRM_HTTP_ONLY "$COMMIT" -- services/crm-service/src/server.ts; then
      die "Scaled rollback needs a complete compatible release. Drain and redeploy one instance per docs/runbooks/crm-scale.md."
    fi
    NEXUS_TARGET_COMPOSE_FILES+=(-f docker-compose.crm-scale.yml)
  fi
fi

echo "=== Rolling back to last known-good ==="
echo "  IMAGE_TAG=${IMAGE_TAG:-<none>}  COMMIT=${COMMIT:-<none>}  recorded=${RECORDED_AT:-?}"

if [ -n "$IMAGE_TAG" ]; then
  export IMAGE_TAG REGISTRY GHCR_OWNER
  export GIT_SHA="${COMMIT:-$IMAGE_TAG}"
  export BUILT_AT="${BUILT_AT:-unknown}"
  echo "→ restoring image tag $IMAGE_TAG"
  # Images alone are half a rollback: the compose files and every bind-mounted
  # config come from the checkout, so the old images would come back up under the
  # new tree. Restore the tree first, and stop if it cannot be restored.
  rollback_tree_restore "$COMMIT" || exit 1
  if [ "$#" -eq 0 ]; then
    compose pull || true
    compose up -d --force-recreate
  else
    compose pull "$@" || true
    compose up -d --force-recreate --no-deps "$@"
  fi
elif [ -n "$COMMIT" ]; then
  if [ "$#" -eq 0 ]; then
    echo "❌ Build-on-host rollback needs explicit service names." >&2
    exit 1
  fi
  echo "→ restoring commit $COMMIT (rebuild required)"
  rollback_tree_restore "$COMMIT" || exit 1
  for svc in "$@"; do
    echo "  building $svc ..."
    compose build "$svc"
  done
  compose up -d --force-recreate --no-deps "$@"
else
  echo "❌ State file has neither IMAGE_TAG nor COMMIT. Refusing to proceed." >&2
  exit 1
fi

echo "=== Verifying health ==="
sleep 8
if [ -x scripts/prod/health-gate.sh ]; then
  # Same gate the deploy uses: container health + the public edge answering.
  # A rollback must not be reported as failed because this host has no domain, so
  # the loopback check is asked for by name here and health-gate prints that it
  # is loopback.
  NEXUS_ENV_FILE="$ENV_FILE" bash scripts/prod/health-gate.sh --timeout 300 --env-file "$ENV_FILE" --local-edge
elif [ -x scripts/health-check.sh ]; then
  sh scripts/health-check.sh
else
  compose ps
fi

echo "✅ Rollback complete"
