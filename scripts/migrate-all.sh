#!/bin/sh
set -eu

echo "╔══════════════════════════════════════════════╗"
echo "║     NEXUS — Prisma Migration Runner          ║"
echo "╚══════════════════════════════════════════════╝"

# Safety: default to deploy mode. Override with MODE=dev only in local development.
MIGRATE_MODE="${MODE:-deploy}"

case "$MIGRATE_MODE" in
  deploy)
    echo "ℹ️  Running in DEPLOY mode (prisma migrate deploy)"
    ;;
  dev)
    echo "⚠️  Running in DEV mode (prisma migrate dev) — NOT for production"
    ;;
  *)
    echo "❌ Unknown MODE='$MIGRATE_MODE'. Use 'deploy' or 'dev'"
    exit 1
    ;;
esac

# Deployed services that own a Prisma schema. Keep this in sync with
# docker-compose.yml; intentionally decommissioned split services are excluded.
SERVICES="
auth-service
crm-service
finance-service
billing-service
notification-service
comm-service
storage-service
workflow-service
integration-service
blueprint-service
approval-service
cadence-service
campaign-service
territory-service
planning-service
reporting-service
portal-service
knowledge-service
incentive-service
data-service
chatbot-service
document-service
email-sync-service
activities-service
metadata-service
notes-service
audit-consumer
outbox-relay
search-service
ticket-service
"

FAILED=""

for svc in $SERVICES; do
  SCHEMA="services/$svc/prisma/schema.prisma"
  if [ ! -f "$SCHEMA" ]; then
    echo "❌ Expected Prisma schema missing for deployed service $svc"
    FAILED="$FAILED $svc"
    continue
  fi

  echo ""
  echo "→ Migrating $svc..."

  # The tenant session functions go in FIRST, before any service migration. A
  # service migration that writes its own policy references them (approval-service's
  # ApprovalStep policy is the first), and on a fresh host this loop is what runs
  # before any posture is applied, so without this line the deploy fails at
  # 'function nexus_cross_tenant() does not exist'. Same file as apply-rls.sh uses:
  # one source of truth, no second copy in a second path.
  if [ "$MIGRATE_MODE" = "deploy" ]; then
    SVC_ENV="$(printf '%s' "$svc" | tr '[:lower:]-' '[:upper:]_')_DATABASE_URL"
    eval "SVC_URL=\${$SVC_ENV:-\${DATABASE_URL:-}}"
    if [ -z "$SVC_URL" ]; then
      echo "  ✗ $svc has no $SVC_ENV and no DATABASE_URL; refusing to migrate without the tenant functions"
      FAILED="$FAILED $svc"
      continue
    fi
    # The role before the functions: a migration that writes a policy TO
    # nexus_app needs the role to exist, and a policy that calls
    # nexus_current_tenant() needs the function. Same order as a deploy, and the
    # role file carries no password, so this creates the role and asserts its
    # attributes without touching the credential apply-rls.sh sets.
    if psql "$SVC_URL" -v ON_ERROR_STOP=1 -q \
         -f infrastructure/postgres/migrations/20261210120200_app_role.sql >/dev/null; then
      echo "  ✓ $svc application role in place"
    else
      echo "  ✗ $svc FAILED to install the application role"
      FAILED="$FAILED $svc"
      continue
    fi
    if psql "$SVC_URL" -v ON_ERROR_STOP=1 -q \
         -f infrastructure/postgres/migrations/20261210110000_tenant_functions.sql >/dev/null; then
      echo "  ✓ $svc tenant functions in place"
    else
      echo "  ✗ $svc FAILED to install the tenant functions"
      FAILED="$FAILED $svc"
      continue
    fi
  fi

  if [ "$MIGRATE_MODE" = "deploy" ]; then
    if (cd "services/$svc" && pnpm prisma migrate deploy 2>&1); then
      echo "  ✓ $svc migrated"
    else
      echo "  ✗ $svc FAILED"
      FAILED="$FAILED $svc"
    fi
  elif (cd "services/$svc" && pnpm prisma migrate dev --name init 2>&1); then
    echo "  ✓ $svc migrated"
  else
    echo "  ✗ $svc FAILED"
    FAILED="$FAILED $svc"
  fi
done

echo ""
if [ -z "$FAILED" ]; then
  echo "✅ All migrations complete."
else
  echo "❌ The following services failed to migrate:"
  for svc in $FAILED; do
    echo "   - $svc"
  done
  exit 1
fi
