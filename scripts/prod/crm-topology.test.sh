#!/usr/bin/env bash
# Render in memory only. Never write the resolved service environment to logs or files.
set -euo pipefail
cd "$(dirname "$0")/../.."
. scripts/prod/lib.sh
. scripts/prod/crm-capacity.sh
NEXUS_ENV_FILE="$(mktemp)"
trap 'rm -f -- "$NEXUS_ENV_FILE"' EXIT
echo 'NEXUS_CRM_REPLICAS=3' >"$NEXUS_ENV_FILE"
render() { nexus_compose config --format json 2>/dev/null; }
render | crm_check_topology
for change in \
  '.services["crm-http-2"].environment.CRM_HTTP_ONLY = "false"' \
  '.services["crm-http-3"].ports = [{"target":3001}]' \
  '.services["crm-http-2"].environment.INTERNAL_SERVICE_TOKEN = "drift"' \
  '.services["crm-http-2"].environment.TRUST_PROXY_HOSTS = "wrong"' \
  '.services["crm-http-2"].image = "wrong"' \
  '.services["crm-http-3"].volumes = .services["crm-http-2"].volumes' \
  '.services["crm-router"].environment = {"JWT_SECRET":"invalid"}' \
  '.services.web.deploy.resources.limits.cpus = 1'; do
  if render | jq "$change" | crm_check_topology; then
    echo "Unexpected acceptance of inconsistent scaled configuration" >&2
    exit 1
  fi
done
# Exercise runtime inspection with the real rendered model and simulated
# container observations. The Compose command still never contacts a daemon.
(
  curl() { [[ "$*" == *http://127.0.0.1:3001/ready && "$host_ready" == true ]]; }
  expected_cpus=4000000000
  docker() {
    case "$1" in
      info) echo 16 ;;
      compose)
        while [[ $# -gt 0 ]]; do
          case "$1" in
            config) command docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.crm-scale.yml --env-file "$NEXUS_ENV_FILE" --profile prod config --format json ;;
            ps) echo "$3" ;;
            exec)
              case "$3" in
                crm-service) echo false ;;
                crm-http-2|crm-http-3) echo "$http_only" ;;
                web) [[ "$web_ready" == true ]] ;;
                *) return 1 ;;
              esac ;;
            *) shift; continue ;;
          esac
          return
        done
        return 1 ;;
      inspect)
        case "$3" in
          *NanoCpus*) case "$4" in web|notification-service) echo 2000000000 ;; *) echo "$expected_cpus" ;; esac ;;
          *Health*) echo healthy ;;
          *NetworkMode*) echo "container:$primary_id" ;;
          *Id*) echo "$4" ;;
          *) return 1 ;;
        esac ;;
      exec) [[ "$*" != *"$failed_probe"* ]] ;;
      *) return 1 ;;
    esac
  }
  primary_id=crm-service http_only=true web_ready=true host_ready=true failed_probe=none
  export NEXUS_CRM_CPUS=4
  crm_capacity running
  for change in primary_id=old http_only=false web_ready=false host_ready=false failed_probe=127.0.0.1:3001; do
    if (export "${change?}"; crm_capacity running) 2>/dev/null; then
      echo "Unexpected acceptance of runtime mismatch $change" >&2
      exit 1
    fi
  done
)
echo 'NEXUS_CRM_REPLICAS=1' >"$NEXUS_ENV_FILE"
render | jq -e '.services["crm-service"] and (.services["crm-router"] == null) and (.services["crm-http-2"] == null)' >/dev/null
echo 'NEXUS_CRM_REPLICAS=2' >"$NEXUS_ENV_FILE"
if render >/dev/null; then echo 'Unexpected unsupported replica count' >&2; exit 1; fi
echo "CRM single-instance and three-instance deployment configurations verified"
