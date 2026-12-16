#!/usr/bin/env bash
# Print the mesh key placement table, derived from the issuer set, docker-compose.yml
# and each service's Dockerfile, so it cannot drift from them.
#
# Usage: scripts/prod/mesh-placement.sh [--out /etc/nexus/mesh]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="/etc/nexus/mesh"
[ "${1:-}" = "--out" ] && OUT="${2:?}"
printf '| issuer (kid) | compose service | private key on the host | mounted read-only at | container user |\n|---|---|---|---|---|\n'
count=0; unplaced=0
for s in $("$HERE/mesh-issuers.sh" "$ROOT"); do
  count=$((count + 1))
  df="$ROOT/services/$s/Dockerfile"
  user="$( [ -f "$df" ] && sed -n 's/^USER[[:space:]]\{1,\}//p' "$df" | tail -1 || true )"
  uid="$( [ -f "$df" ] && sed -n 's/.*adduser.*--uid \([0-9]\{1,\}\).*/\1/p' "$df" | head -1 || true )"
  who="${user:-none (root)}${uid:+ (uid $uid)}"
  if grep -q "^  $s:" "$ROOT/docker-compose.yml"; then
    printf '| %s | %s | %s/keys/%s.pem | /run/secrets/mesh-signing-key.pem | %s |\n' "$s" "$s" "$OUT" "$s" "$who"
  else
    unplaced=$((unplaced + 1))
    printf '| %s | NONE: no service in docker-compose.yml | %s/keys/%s.pem | nowhere to mount | %s |\n' "$s" "$OUT" "$s" "$who"
  fi
done
printf '\n%s issuers, %s with no compose service.\n' "$count" "$unplaced"
