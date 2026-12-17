#!/usr/bin/env bash
# Plan small batches from the Compose project root. --apply may recreate containers.
set -euo pipefail

case "${1:-}" in
  ""|--dry-run) apply=false ;;
  --apply) apply=true ;;
  *) echo "Usage: $0 [--dry-run|--apply]" >&2; exit 2 ;;
esac

# Only read the target setting. Never print the resolved Compose environment.
services=$(docker compose config --format json | python3 -c '
import json, sys
for name, spec in json.load(sys.stdin)["services"].items():
    value = (spec.get("environment") or {}).get("RATE_LIMIT_MAX")
    if value is not None:
        if not str(value).isdigit() or int(value) < 1:
            sys.exit("Invalid rate limit on " + name)
        print(name, value)
' | tr -d '\r')
running=$(docker compose ps --services --status running | tr -d '\r')
batch=()
declare -A limits
deploy_batch() {
  echo "Services ${batch[*]}"
  if "$apply"; then
    docker compose up -d --no-deps --no-build "${batch[@]}"
    for service in "${batch[@]}"; do
      actual=$(docker compose exec -T "$service" printenv RATE_LIMIT_MAX | tr -d '\r')
      if [[ "$actual" != "${limits[$service]}" ]]; then
        echo "Rate limit was not applied to $service" >&2
        exit 1
      fi
    done
  fi
  batch=()
}
count=0
while read -r service value; do
  [[ -n "$service" ]] || continue
  grep -Fxq -- "$service" <<< "$running" || continue
  batch+=("$service")
  limits[$service]=$value
  (( count += 1 ))
  if (( ${#batch[@]} == 6 )); then deploy_batch; fi
done <<< "$services"
if (( ${#batch[@]} > 0 )); then deploy_batch; fi
if (( count == 0 )); then echo "No running services declare RATE_LIMIT_MAX" >&2; exit 1; fi
if ! "$apply"; then echo "Dry run only. Pass --apply to update these services."; fi
