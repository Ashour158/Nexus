#!/usr/bin/env bash
# Offline harness. No database or Docker daemon is used here.
set -euo pipefail
. "$(dirname "$0")/metering-preflight.sh"

nexus_compose() {
  if [[ "${!#}" = nexus_metadata ]]; then
    cat >/dev/null
    printf '616263\tcustom_modules\t1234\n'
  else
    [[ "${!#}" = nexus_auth ]] || return 1
    cat
  fi
}
program=$(metering_preflight)
[[ "$program" = *'616263'* && "$program" = *'UsageCounter'* && "$program" = *'COMMIT;'* ]]
for metric in custom_modules sandboxes e_invoices whatsapp_conversations workflow_runs ai_agent_runs; do
  [[ "$program" = *"$metric"* ]]
done
# Collection failures must never look like empty inventory.
nexus_compose() { [[ "${!#}" != nexus_metadata ]]; }
if metering_preflight; then exit 1; fi
# Authentication, policy or capacity failures must reach the deploy gate.
nexus_compose() { cat >/dev/null; [[ "${!#}" = nexus_metadata ]]; }
if metering_preflight; then exit 1; fi
