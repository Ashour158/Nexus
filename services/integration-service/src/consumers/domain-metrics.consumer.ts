import { tenantBound } from './tenant-bound.js';
import { Counter } from 'prom-client';
import { NexusConsumer, TOPICS } from '@nexus/kafka';

// Delivery telemetry only. No payloads or tenant identifiers in metric labels.
// Explicit opt-in: a new event must not pass the contract gate automatically.
const DELIVERY_SIGNALS = [
  'auth.governance.audited',
  'automation.loop_guard.tripped',
  'automation.rate_cap.tripped',
  'campaign.send.requested',
  'chat.handed_off',
  'chat.message',
  'chat.session_started',
  'data.ownership.transfer',
  'file.deleted',
  'file.uploaded',
  'gdpr.export.requested',
  'import.record.created',
  'workflow.completed',
] as const;

const deliveries = new Counter({
  name: 'nexus_domain_event_deliveries_total',
  help: 'Kafka deliveries by bounded event type, including retries (not business completions)',
  labelNames: ['event'],
});

export async function startDomainMetrics() {
  const consumer = new NexusConsumer('integration-service.domain-metrics');
  for (const type of DELIVERY_SIGNALS) {
    consumer.on(type, tenantBound(async () => { deliveries.inc({ event: type }); }));
  }
  await consumer.subscribe([
    TOPICS.WORKFLOWS, TOPICS.AUDIT, TOPICS.EMAILS, TOPICS.ACTIVITIES,
    TOPICS.OWNERSHIP, TOPICS.INTEGRATION, TOPICS.GDPR_EXPORT,
  ]);
  await consumer.start();
  return consumer;
}
