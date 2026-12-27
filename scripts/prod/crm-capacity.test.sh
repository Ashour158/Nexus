#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/crm-capacity.sh"
reject() {
  if "$@"; then
    echo "Unexpected acceptance $*" >&2
    exit 1
  fi
}
crm_check_budget 16 4.0 enterprise
crm_check_budget 2 1.5 pilot
reject crm_check_budget 16 1 enterprise
reject crm_check_budget 16 3.99 enterprise
reject crm_check_budget 2 4 pilot
reject crm_check_budget 16 0 pilot
reject crm_check_budget 16 '' enterprise
reject crm_check_budget 16 4 unknown
reject crm_check_budget '' 4 enterprise
NEXUS_ENV_FILE=/dev/null
nexus_compose() {
  if [[ $1 == config ]]; then
    printf '{"services":{"crm-service":{"deploy":{"resources":{"limits":{"cpus":"4.0"}}}}}}\n'
  else
    printf 'first\nsecond\n'
  fi
}
docker() {
  case "$1" in
    info) echo 16 ;;
    inspect) if [[ "$4" == second ]]; then echo "$second"; else echo 4000000000; fi ;;
    *) return 1 ;;
  esac
}
second=4000000000
crm_capacity running
second=1000000000
reject crm_capacity running
echo "CRM capacity checks passed"
