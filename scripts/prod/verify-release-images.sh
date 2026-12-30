#!/usr/bin/env bash
# Compare the running application containers to the exact requested release.
# Only image references, content IDs and restart counts go to the CI log.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
[[ ${1:-} =~ ^[0-9a-f]{40}$ ]] || die "Expected a full git revision"
export IMAGE_TAG="$1" GIT_SHA="$1"
services="$(nexus_compose config --services)"
checked=0
for service in $services; do
  case "$service" in
    *-service|crm-http-2|crm-http-3|web|audit-consumer|outbox-relay) ;;
    *) continue ;;
  esac
  ids="$(nexus_compose ps --all --quiet "$service")"
  [[ -n "$ids" ]] || die "No container for $service"
  for id in $ids; do
    state="$(docker inspect --format '{{.State.Status}} {{.RestartCount}} {{.Config.Image}} {{.Image}}' "$id")"
    read -r status restarts image digest <<< "$state"
    [[ "$status" = running && "$restarts" = 0 ]] || die "$service status=$status restarts=$restarts"
    [[ "$image" = *":$1" ]] || die "$service has the wrong release tag"
    [[ "$(docker image inspect --format '{{.Id}}' "$image")" = "$digest" ]] || die "$service has the wrong image ID"
    ok "$service $image $digest restarts=$restarts"
    checked=$((checked + 1))
  done
done
((checked > 0)) || die "No release images verified"
