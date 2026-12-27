#!/usr/bin/env bash
# Run the production service-utils build on an isolated volume, never the
# deployed service or its audit records. No runtime credentials are inherited.
set -euo pipefail
cd "$(dirname "$0")"
image=${1:-$(docker inspect -f '{{.Image}}' nexus-crm)}
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
docker image inspect "$image" >/dev/null
tag=nexus-audit-drill-$(openssl rand -hex 12)
export AUDIT_RECOVERY_KEY
AUDIT_RECOVERY_KEY=$(openssl rand -hex 32)
volume=$(docker volume create --label "nexus.audit-drill=$tag" "$tag")
[[ "$volume" == "$tag" ]]
cleanup() {
  if [[ "$(docker inspect -f '{{index .Config.Labels "nexus.audit-drill"}}' "$tag" 2>/dev/null || true)" == "$tag" ]]; then
    docker rm -f "$tag" >/dev/null
  fi
  [[ "$(docker volume inspect -f '{{index .Labels "nexus.audit-drill"}}' "$volume")" == "$tag" ]]
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT
for phase in write recover; do
  docker run --rm -i --pull never --name "$tag" --label "nexus.audit-drill=$tag" \
    --network none --user 1001:1001 --read-only --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,noexec \
    --mount "type=volume,src=$volume,dst=/var/lib/nexus/audit-spool" \
    -e AUDIT_SPOOL_DIR=/var/lib/nexus/audit-spool -e AUDIT_RECOVERY_KEY \
    -e AUDIT_TRAIL=true -e AUDIT_PUBLISH_TIMEOUT_MS=3000 -e LOG_LEVEL=error \
    -e DRILL_PHASE="$phase" --entrypoint node "$image" \
    --input-type=module < audit-spool-drill.mjs
done
