#!/usr/bin/env bash
# THE ONE PLACE THE DEPLOY TARGET IS CHOSEN.
#
# Every deploy script reads its target from here, so moving Nexus to a different
# kind of host is a one-line change in one file rather than a rewrite of the
# deploy path. Sourced by scripts/prod/lib.sh; never executed directly.
#
# Two kinds are defined:
#
#   vps       (default) One Linux host runs the whole stack: Postgres, Redis,
#             Kafka, Meilisearch, MinIO, ClickHouse, Keycloak, Kong, Prometheus,
#             Alertmanager, the 30+ services, and Caddy as the public edge.
#             This is the only kind that runs the full stack today.
#
#   managed   Data services are provided by a platform and the host runs app
#             containers only. Selected by setting NEXUS_TARGET_KIND=managed and
#             providing deploy/target-managed.yml (see the .example file). The
#             override file is where the local data services are switched off and
#             the connection settings are pointed at the platform.
#
# Override without editing this file:
#   NEXUS_TARGET_KIND=managed sudo -E scripts/prod/deploy.sh
#
# Everything below is derived, so nothing else in the tree needs to know which
# kind of target is in use.

NEXUS_TARGET_KIND="${NEXUS_TARGET_KIND:-vps}"

# Files that make up the stack. Order matters: later files win.
NEXUS_TARGET_COMPOSE_FILES=()
# Which service serves the public edge, if this target runs one.
NEXUS_TARGET_EDGE=""
# How the pre-deploy snapshot reaches Postgres: "container" (the compose
# postgres service) or "tcp" (PGHOST/PGPORT, for a managed database).
NEXUS_TARGET_BACKUP_MODE="container"
# Services that must be up before migrations can run.
NEXUS_TARGET_DATASTORE_SERVICES=""

nexus_target_error() {
  printf 'target: %s\n' "$*" >&2
  return 1
}

case "$NEXUS_TARGET_KIND" in
  vps)
    NEXUS_TARGET_COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.prod.yml)
    NEXUS_TARGET_EDGE="caddy"
    NEXUS_TARGET_BACKUP_MODE="container"
    NEXUS_TARGET_DATASTORE_SERVICES="postgres pgbouncer redis"
    NEXUS_TARGET_DESCRIPTION="single host, full stack (compose: base + prod)"
    ;;

  managed)
    if [ ! -f deploy/target-managed.yml ]; then
      nexus_target_error "NEXUS_TARGET_KIND=managed needs deploy/target-managed.yml.
       Copy deploy/target-managed.yml.example to deploy/target-managed.yml and fill
       in the platform endpoints. That file is the only place the platform-specific
       parts live; nothing else in the deploy path changes.
       Without it the stack would silently try to start a local Postgres, Kafka and
       ClickHouse that this target does not have."
      return 1 2>/dev/null || exit 1
    fi
    NEXUS_TARGET_COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.prod.yml -f deploy/target-managed.yml)
    # A managed platform usually terminates TLS itself; set this to the service
    # that fronts the app if the platform gives you one, empty if it does not.
    NEXUS_TARGET_EDGE="${NEXUS_TARGET_EDGE:-}"
    NEXUS_TARGET_BACKUP_MODE="tcp"
    NEXUS_TARGET_DATASTORE_SERVICES=""
    NEXUS_TARGET_DESCRIPTION="managed data services, app containers only"
    ;;

  *)
    nexus_target_error "unknown NEXUS_TARGET_KIND='$NEXUS_TARGET_KIND'. Use 'vps' or 'managed'."
    return 1 2>/dev/null || exit 1
    ;;
esac

export NEXUS_TARGET_KIND NEXUS_TARGET_EDGE NEXUS_TARGET_BACKUP_MODE NEXUS_TARGET_DESCRIPTION
