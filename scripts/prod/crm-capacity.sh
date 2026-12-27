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

# Validate the rendered model in memory. The input includes secrets, so jq
# only returns a boolean. CRM replicas must agree on every policy and credential.
crm_check_topology() {
  jq -e '
    def common: .environment | del(.PORT, .CRM_HTTP_ONLY, .TRUST_PROXY_HOSTS, .TRUST_PROXY_CIDRS);
    def cap: .deploy.resources.limits.cpus | tonumber;
    def spool: [.volumes[] | select(.target == "/var/lib/nexus/audit-spool") | .source] | first;
    .services as $s | $s["crm-service"] as $primary | $s["crm-router"] as $router |
    [$primary,$s["crm-http-2"],$s["crm-http-3"]] as $apps |
    ($primary.environment.PORT == "3101") and ($primary.environment.CRM_HTTP_ONLY == "false") and
    ($primary.environment.TRUST_PROXY_HOSTS == "" and $primary.environment.TRUST_PROXY_CIDRS == "127.0.0.1/32") and
    ($primary.ports | length == 1 and .[0].host_ip == "127.0.0.1" and .[0].target == 3001 and (.[0].published | tostring) == "3001") and
    ($apps | map(spool) | map(select(. != null)) | unique | length == 3) and
    (all($apps[1:][];
      ((.ports // []) | length == 0) and .environment.PORT == "3001" and
      .environment.TRUST_PROXY_HOSTS == "crm-service" and .environment.TRUST_PROXY_CIDRS == "" and
      .environment.CRM_HTTP_ONLY == "true" and .image == $primary.image and
      cap == ($primary | cap) and common == ($primary | common))) and
    ($router.network_mode == "service:crm-service") and ($router.read_only == true) and
    (($router.ports // []) | length == 0) and (($router.environment // {}) | length == 0) and
    ($router.cap_drop | index("ALL") != null) and
    ($s.postgres | cap == 4) and ($s.web | cap == 2) and ($s["notification-service"] | cap == 2)
  ' >/dev/null
}

crm_running_limit() {
  local svc=$1 cap=$2 id actual
  id="$(nexus_compose ps -q "$svc")" || return 1
  [[ -n "$id" && "$id" != *$'\n'* ]] || return 1
  actual="$(docker inspect -f '{{.HostConfig.NanoCpus}}' "$id")" || return 1
  if ! awk -v c="$cap" -v n="$actual" 'BEGIN {exit !(n == c*1000000000)}'; then
    fail "Running $svc CPU limit does not match the release configuration"
    return 1
  fi
}

crm_capacity() {
  local host cap profile count router address primary namespace svc role
  host="$(docker info --format '{{.NCPU}}' 2>/dev/null)" || return 1
  cap="$(nexus_compose config --format json 2>/dev/null |
    jq -er '.services["crm-service"].deploy.resources.limits.cpus' 2>/dev/null)" || return 1
  profile="$(dotenv_value NEXUS_CRM_CAPACITY "$NEXUS_ENV_FILE")" || return 1
  crm_check_budget "$host" "$cap" "${profile:-enterprise}" || return 1
  count="$(crm_replica_count)" || return 1
  if [[ "$count" == 3 ]]; then
    [[ "${profile:-enterprise}" == enterprise ]] || { fail "Scaled CRM requires enterprise capacity"; return 1; }
    nexus_compose config --format json 2>/dev/null | crm_check_topology || {
      fail "Unexpected CRM replica configuration. Check Compose version, release, ports, resources, audit volumes and worker roles."
      return 1
    }
    if ! awk -v c="$cap" -v h="$host" 'BEGIN {exit !(3*c <= h)}'; then
      warn "The CRM CPU limits together exceed host CPUs. Verify capacity with concurrent workloads before promotion."
    fi
  fi
  if [[ "${1:-}" == running ]]; then
    crm_running_limit crm-service "$cap" || return 1
    if [[ "$count" == 3 ]]; then
      crm_running_limit crm-http-2 "$cap" || return 1
      crm_running_limit crm-http-3 "$cap" || return 1
      crm_running_limit postgres 4 || return 1
      crm_running_limit notification-service 2 || return 1
      crm_running_limit web 2 || return 1
      router="$(nexus_compose ps -q crm-router)" || return 1
      [[ -n "$router" && "$(docker inspect -f '{{.State.Health.Status}}' "$router")" == healthy ]] || return 1
      primary="$(nexus_compose ps -q crm-service)" || return 1
      namespace="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$router")" || return 1
      [[ "$namespace" == container:* && "$(docker inspect -f '{{.Id}}' "${namespace#container:}")" == "$(docker inspect -f '{{.Id}}' "$primary")" ]] || {
        fail "CRM router is not attached to the running primary"
        return 1
      }
      for svc in crm-service crm-http-2 crm-http-3; do
        role=true
        if [[ "$svc" == crm-service ]]; then role=false; fi
        [[ "$(nexus_compose exec -T "$svc" printenv CRM_HTTP_ONLY)" == "$role" ]] || {
          fail "Unexpected worker configuration on $svc"
          return 1
        }
      done
      curl -fsS --max-time 5 --noproxy '*' http://127.0.0.1:3001/ready >/dev/null || {
        fail "Host loopback cannot reach the CRM router"
        return 1
      }
      nexus_compose exec -T web node -e 'fetch("http://crm-service:3001/ready", { signal: AbortSignal.timeout(5000) }).then(r => process.exit(r.ok ? 0 : 1))' || {
        fail "Web cannot reach the CRM router"
        return 1
      }
      for address in 127.0.0.1:3001 127.0.0.1:3101 crm-http-2:3001 crm-http-3:3001; do
        docker exec "$router" wget -T 5 -qO- "http://$address/ready" >/dev/null || {
          fail "CRM health probe failed at $address"
          return 1
        }
      done
      ok "CRM router and three upstream probes passed"
    fi
  fi
}
