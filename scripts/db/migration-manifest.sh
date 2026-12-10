#!/usr/bin/env bash
# The one place that says which Prisma schemas get migrated, and in what order.
#
# Sourced by:
#   scripts/db-migrate-all.sh   host/CI driver
#   scripts/prod/migrate.sh     production driver, one-off containers per service
#
# so the two can never disagree about the list or the order.
#
# The rules this file enforces:
#   - the order is explicit and recorded here; nothing is taken from the order
#     the filesystem happens to return
#   - every prisma/schema.prisma in the tree must appear in MIGRATION_ORDER, and
#     every entry in MIGRATION_ORDER must still exist in the tree. Either
#     mismatch is a hard error, so the list cannot go stale the way the old
#     hardcoded array did (it named a service that no longer existed and missed
#     twenty-two that did)
#   - a schema that exists but is not part of the production stack is named in
#     NOT_IN_STACK with a reason, so it is skipped out loud rather than silently
#
# This file is meant to be sourced, not executed.

# shellcheck shell=bash

# Order: the tiers below are a dependency story, not an alphabetical accident.
# A service's own database is migrated by its own migrations, but the order is
# what an operator reads when a run fails halfway, and it puts the services
# everything else depends on first.
MIGRATION_ORDER=(
  # identity, metadata and storage: everything else references these
  auth-service
  metadata-service
  storage-service
  # core customer and sales records
  crm-service
  comm-service
  activities-service
  notes-service
  leads-service
  deals-service
  quotes-service
  ticket-service
  campaign-service
  # money, planning and approval
  finance-service
  billing-service
  incentive-service
  territory-service
  planning-service
  reporting-service
  approval-service
  # platform, messaging and integration
  audit-consumer
  blueprint-service
  cadence-service
  chatbot-service
  data-service
  document-service
  email-sync-service
  integration-service
  knowledge-service
  notification-service
  outbox-relay
  portal-service
  search-service
  workflow-service
)

# Schemas present in the tree that the production stack does not run. They are
# decommissioned (their docker-compose blocks are gone) but their directories
# have not been deleted yet, so a migration driver that derives its list from
# the tree would still find them. Recorded here with the reason, skipped by
# default, migrated only when someone asks for them by name.
NOT_IN_STACK=(
  "deals-service:decommissioned, not in docker-compose.yml (deal authority is crm-service)"
  "leads-service:decommissioned, not in docker-compose.yml (lead authority is crm-service)"
  "quotes-service:decommissioned, not in docker-compose.yml (quote authority is finance-service)"
)

manifest_repo_root() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  printf '%s\n' "$(cd "$here/../.." && pwd)"
}

# Every schema in the tree, sorted, one service per line.
manifest_discovered() {
  local root
  root="$(manifest_repo_root)"
  find "$root/services" "$root/apps" -maxdepth 3 -name 'schema.prisma' \
    -not -path '*/node_modules/*' 2>/dev/null \
    | sed -E 's#/prisma/schema\.prisma$##; s#.*/##' \
    | sort -u
}

manifest_reason_for_skip() {
  local svc="$1" entry
  for entry in "${NOT_IN_STACK[@]}"; do
    [ "${entry%%:*}" = "$svc" ] && { printf '%s' "${entry#*:}"; return 0; }
  done
  return 1
}

# Die unless the recorded list and the tree agree exactly.
manifest_verify() {
  local discovered listed missing extra
  discovered="$(manifest_discovered)"
  listed="$(printf '%s\n' "${MIGRATION_ORDER[@]}" | sort -u)"

  missing="$(comm -13 <(printf '%s\n' "$listed") <(printf '%s\n' "$discovered"))"
  extra="$(comm -23 <(printf '%s\n' "$listed") <(printf '%s\n' "$discovered"))"

  if [ -n "$missing" ]; then
    printf 'error: these services have a prisma/schema.prisma but are missing from MIGRATION_ORDER in scripts/db/migration-manifest.sh:\n' >&2
    printf '%s\n' "$missing" | sed 's/^/         /' >&2
    printf '       Add them (with their place in the order) or delete the directory. A schema that exists must be migrated.\n' >&2
    return 1
  fi
  if [ -n "$extra" ]; then
    printf 'error: MIGRATION_ORDER lists services that no longer have a prisma/schema.prisma:\n' >&2
    printf '%s\n' "$extra" | sed 's/^/         /' >&2
    printf '       Remove them from scripts/db/migration-manifest.sh.\n' >&2
    return 1
  fi
  return 0
}

# Services to migrate in the production stack, in order: everything except the
# recorded not-in-stack entries.
manifest_services_in_stack() {
  local svc skip
  for svc in "${MIGRATION_ORDER[@]}"; do
    skip=0
    for entry in "${NOT_IN_STACK[@]}"; do
      [ "${entry%%:*}" = "$svc" ] && skip=1
    done
    [ "$skip" -eq 0 ] && printf '%s\n' "$svc"
  done
}

manifest_services_all() {
  printf '%s\n' "${MIGRATION_ORDER[@]}"
}

manifest_services_not_in_stack() {
  local entry
  for entry in "${NOT_IN_STACK[@]}"; do
    printf '%s\n' "${entry%%:*}"
  done
}

# The env var a service's datasource reads, e.g. CRM_DATABASE_URL.
manifest_datasource_var() {
  local svc="$1" root
  root="$(manifest_repo_root)"
  sed -n 's/^[[:space:]]*url[[:space:]]*=[[:space:]]*env("\([A-Z0-9_]*\)").*/\1/p' \
    "$root/services/$svc/prisma/schema.prisma" | head -n1
}

# The generated client directory name, e.g. crm-client.
manifest_client_dir() {
  local svc="$1" root out
  root="$(manifest_repo_root)"
  out="$(sed -n 's/^[[:space:]]*output[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' \
    "$root/services/$svc/prisma/schema.prisma" | head -n1)"
  if [ -n "$out" ]; then
    basename "$out"
  else
    printf '%s-client\n' "${svc%-service}"
  fi
}
