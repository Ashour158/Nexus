#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"
valid_integration_key "$(printf '%032d' 0)"
valid_integration_key "$(printf '%064d' 0)"
valid_integration_key "$(printf '%043d' 1)="
valid_integration_key "$(printf '%043d' 1)"
for malformed in "" "$(printf '%031d' 0)" "$(printf '%033d' 0)" "$(printf '%044d' 0)" "$(printf '%063d' 0)z"; do
  if valid_integration_key "$malformed"; then die "Accepted an invalid integration key"; fi
done
ok "Integration key compatibility checks passed"
