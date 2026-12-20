#!/bin/bash
# Apply the rate-limit ceiling to the running stack.
#
# No image rebuild: RATE_LIMIT_MAX is now declared in each service's
# `environment:` block, so recreating the containers is enough to pick it up.
# Batched because the droplet is load-fragile — recreating 30 containers at once
# has previously caused transient OOM.
set -x
cd /opt/nexus

docker compose up -d --no-deps --no-build \
  auth-service crm-service finance-service notification-service search-service metadata-service

docker compose up -d --no-deps --no-build \
  activities-service notes-service realtime-service workflow-service integration-service blueprint-service

docker compose up -d --no-deps --no-build \
  analytics-service comm-service storage-service approval-service data-service document-service

docker compose up -d --no-deps --no-build \
  chatbot-service cadence-service territory-service planning-service reporting-service portal-service

docker compose up -d --no-deps --no-build \
  knowledge-service incentive-service email-sync-service billing-service ticket-service campaign-service

echo "RATE LIMIT DEPLOY DONE"

# Verify the variable actually reached a container — a silent no-op here is the
# exact failure mode that made the prod-overlay edit useless.
docker exec nexus-crm printenv RATE_LIMIT_MAX
docker exec nexus-notifications printenv RATE_LIMIT_MAX
