#!/usr/bin/env bash
# Exercise the actual staging sequence with no network access or real database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
startup="$(sed -n '/# Prepare the synthetic pilot/,/bash scripts\/prod\/migrate.sh/p' .github/workflows/deploy-staging.yml)"
[[ "$startup" == *'bash scripts/prod/migrate.sh'* ]] || exit 1

# Run in a new shell to preserve errexit inside the failure case as well.
simulate() {
  NEXUS_TARGET_KIND=vps NEXUS_COMPOSE_PROFILE=prod NEXUS_EXTERNAL_PROVIDERS_ENABLED=true \
    IMAGE_TAG=fixture FAIL_START="$1" bash -euo pipefail -c '
      echo() { :; }
      psql() { return 1; }
      docker() {
        [[ "$NEXUS_EXTERNAL_PROVIDERS_ENABLED" == false ]] || exit 10
        if [[ "$1" == info ]]; then printf "16\n"; return 0; fi
        [[ "$*" == "compose -f docker-compose.yml -f docker-compose.prod.yml --env-file /etc/nexus/staging.env --profile prod "* ]] || exit 11
        shift 9
        if [[ "$1" == config ]]; then
          printf "%s\n" "{\"services\":{\"crm-service\":{\"deploy\":{\"resources\":{\"limits\":{\"cpus\":4}}}}}}"
          return 0
        fi
        printf "%s\n" "$*"
        [[ "$1" != up || "$FAIL_START" == no ]]
      }
      bash() {
        [[ "$*" == "scripts/prod/migrate.sh --create-missing-dbs --env-file /etc/nexus/staging.env" ]] || exit 12
        printf "migrate\n"
      }
      '"$startup"
}

expected="pull
up -d --wait --wait-timeout 180 postgres pgbouncer redis"
actual="$(simulate no)"
[[ "$actual" == "$expected"$'\n'migrate ]] || { echo "Unexpected startup: $actual" >&2; exit 1; }
if actual="$(simulate yes)"; then
  echo 'Failed startup did not stop deployment' >&2
  exit 1
fi
[[ "$actual" == "$expected" ]] || { echo "Unexpected failure trace: $actual" >&2; exit 1; }
echo 'Staging starts only healthy datastores before migrations and stops on failure.'
