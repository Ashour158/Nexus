#!/usr/bin/env bash
# Print the services that may issue a mesh capability token, one per line.
#
# The set is derived, never written down: a service is a candidate issuer when
# its non-test source under services/<name>/ uses the internal client or carries the shared-secret header
# today, because those are the callers D2 moves onto capability tokens. That is
# an upper bound. The authoritative set is what each callee's
# nexus_mesh_internal_auth_total counter observes once a call site mints, and
# the `issuers` lists in packages/service-utils/src/mesh-capability-policy.ts
# are filled from that. A key for a service that never mints is harmless; a
# missing key for one that does is a refused call, so the bound errs wide.
#
# Usage: scripts/prod/mesh-issuers.sh [repo-root]
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
[ -d "$ROOT/services" ] || { echo "no services/ under $ROOT" >&2; exit 1; }
grep -rIl --include='*.ts' --exclude-dir=node_modules --exclude-dir=dist \
     --exclude-dir=__tests__ --exclude='*.test.ts' --exclude='*.spec.ts' \
     -e 'x-service-token' -e 'callInternalService' "$ROOT/services" 2>/dev/null \
  | sed -e "s#^$ROOT/services/##" -e 's#/.*##' \
  | sort -u
