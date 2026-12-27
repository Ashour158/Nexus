#!/usr/bin/env bash
# Sourced by preflight, staging and post-start checks. Only print CPU counts.
# Use the effective compose configuration so an overridden limit is visible.
crm_check_budget() {
  local host=$1 cap=$2 profile=$3
  [[ "$host" =~ ^[1-9][0-9]*$ && "$cap" =~ ^[0-9]+([.][0-9]+)?$ ]] || {
    fail "cannot verify Docker host or CRM CPU limit"
    return 1
  }
  if ! awk -v c="$cap" -v h="$host" 'BEGIN {exit !(c >= 1 && c <= h)}'; then
    fail "CRM CPU limit $cap is outside 1 to $host CPUs available on this host"
    return 1
  fi
  case "$profile" in
    enterprise)
      if ! awk -v c="$cap" 'BEGIN {exit !(c >= 4)}'; then
        fail "CRM needs at least four CPUs for the tested 500-session workload. For a smaller pilot declare NEXUS_CRM_CAPACITY=pilot explicitly."
        return 1
      fi
      ok "CRM CPU limit $cap on $host CPUs. Verify throughput separately."
      ;;
    pilot) warn "Small pilot capacity selected ($cap CRM CPUs). No 500-session certification." ;;
    *) fail "NEXUS_CRM_CAPACITY must be enterprise or pilot"; return 1 ;;
  esac
}

crm_capacity() {
  local host cap profile ids id actual
  host="$(docker info --format '{{.NCPU}}' 2>/dev/null)" || return 1
  cap="$(nexus_compose config --format json 2>/dev/null |
    jq -er '.services["crm-service"].deploy.resources.limits.cpus' 2>/dev/null)" || return 1
  profile="$(dotenv_value NEXUS_CRM_CAPACITY "$NEXUS_ENV_FILE")" || return 1
  crm_check_budget "$host" "$cap" "${profile:-enterprise}" || return 1
  if [[ "${1:-}" == running ]]; then
    ids="$(nexus_compose ps -q crm-service)" || return 1
    [[ -n "$ids" ]] || return 1
    for id in $ids; do
      actual="$(docker inspect -f '{{.HostConfig.NanoCpus}}' "$id")" || return 1
      if ! awk -v c="$cap" -v n="$actual" 'BEGIN {exit !(n == c*1000000000)}'; then
        fail "Running CRM CPU limit does not match the release configuration"
        return 1
      fi
    done
  fi
}
