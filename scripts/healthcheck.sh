#!/usr/bin/env bash
#
# Nexus health check — polls every service's /health over the internal docker
# network (via the crm container) and exits non-zero if any is unhealthy.
# Optional: set HEALTHCHECK_WEBHOOK to POST a summary to Slack/Discord on failure.
#
# Run it on a schedule with scripts/install-health-monitor.sh (systemd timer), not cron.
set -uo pipefail

EXEC_CONTAINER="${EXEC_CONTAINER:-nexus-crm}"

RESULT="$(docker exec "$EXEC_CONTAINER" node -e '
// Every application service in the production stack (docker-compose.yml +
// docker-compose.prod.yml, profile prod). A service that is missing from this
// map is never polled, and the ratio printed below still reads as full coverage
// because the denominator is this map. Six were missing: billing, campaign,
// outbox-relay, audit-consumer, ticket and web. When a service is added to the
// stack it has to be added here in the same commit.
const svc = {
  "auth-service":3000,"crm-service":3001,"finance-service":3002,"notification-service":3003,
  "metadata-service":3004,"realtime-service":3005,"search-service":3006,"workflow-service":3007,
  "analytics-service":3008,"comm-service":3009,"storage-service":3010,"integration-service":3012,
  "blueprint-service":3013,"approval-service":3014,"data-service":3015,"document-service":3016,
  "chatbot-service":3017,"cadence-service":3018,"territory-service":3019,"planning-service":3020,
  "reporting-service":3021,"portal-service":3022,"knowledge-service":3023,"incentive-service":3024,
  "email-sync-service":3026,"notes-service":3032,
  "activities-service":3043,
  "billing-service":3011,"campaign-service":3025,"outbox-relay":3027,
  "audit-consumer":3028,"ticket-service":3029,"web":3000
};
(async () => {
  const down = [];
  await Promise.all(Object.entries(svc).map(async ([n, p]) => {
    try {
      const r = await fetch(`http://${n}:${p}/health`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) down.push(`${n}:${r.status}`);
    } catch { down.push(`${n}:ERR`); }
  }));
  const total = Object.keys(svc).length;
  if (down.length) console.log(`DOWN (${down.length}/${total}): ${down.join(", ")}`);
  else console.log(`ALL HEALTHY (${total}/${total})`);
  process.exit(down.length ? 1 : 0);
})();
')"
STATUS=$?

echo "$(date -u +%FT%TZ) $RESULT"

if [ "$STATUS" -ne 0 ] && [ -n "${HEALTHCHECK_WEBHOOK:-}" ]; then
  curl -sf -X POST -H 'Content-Type: application/json' \
    -d "{\"text\":\"🚨 Nexus health: $RESULT\"}" "$HEALTHCHECK_WEBHOOK" >/dev/null || true
fi

exit "$STATUS"
