// Run inside the matching planning-service image with normal relay replay disabled.
// Default is inspection. No domain topics are published. Missing FX or explicitly selected forecast conflicts
// are applied, using the normal tenant/version fence. Unrelated failures remain
// available in the SAME dead-letter queue, atomically with the offset change.
import { Kafka } from 'kafkajs';
import { runWithTenant } from '@nexus/service-utils/request-context';
import { getPrisma } from './dist/prisma.js';
import { createCategoryMapService } from './dist/services/category-map.service.js';
import { createForecastRollupService, normalizeDealEvent } from './dist/services/forecast-rollup.service.js';

const topic = 'nexus.crm.deals.dlq';
const groupId = 'dlq-replay-' + topic;
const apply = process.env.REPAIR_WINDOW;
if (process.env.REPAIR_KIND && process.env.REPAIR_KIND !== 'forecast-conflict') {
  throw Error('Unknown forecast recovery kind');
}
const kafka = new Kafka({ brokers: process.env.KAFKA_BROKERS.split(','), logLevel: 0 });
const admin = kafka.admin();
const reader = kafka.consumer({ groupId: 'forecast-inspection-' + Date.now(), retry: { retries: 0 } });
const producer = kafka.producer({ transactionalId: 'nexus-fx-recovery-v1', idempotent: true, maxInFlightRequests: 1 });
const prisma = getPrisma();
const service = createForecastRollupService(prisma, { categoryResolver: createCategoryMapService(prisma) });

async function cursor() {
  const groups = await admin.describeGroups([groupId]);
  if (groups.groups.some(g => g.members.length)) throw Error('Stop the replay worker first');
  const [offsets] = await admin.fetchOffsets({ groupId, topics: [topic] });
  return offsets.partitions[0].offset;
}

try {
  await admin.connect();
  const positions = await admin.fetchTopicOffsets(topic);
  if (positions.length !== 1) throw Error('This pilot recovery requires a single partition');
  const [{ low, high }] = positions;
  const start = await cursor();
  const end = apply ? apply.split('-')[1] : high;
  if (apply && apply !== start + '-' + end) throw Error('Stale repair window');
  if (BigInt(start) < BigInt(low) || BigInt(end) > BigInt(high) ||
      BigInt(end) <= BigInt(start) || BigInt(end) - BigInt(start) > 2000n) throw Error('Invalid or empty repair window');
  const rows = new Map();
  await reader.connect();
  await reader.subscribe({ topic, fromBeginning: true });
  await reader.run({ autoCommit: false, eachMessage: async ({ message }) => {
    if (BigInt(message.offset) >= BigInt(start) && BigInt(message.offset) < BigInt(end)) rows.set(message.offset, message);
  } });
  const deadline = Date.now() + 30000;
  while (rows.size < Number(BigInt(end) - BigInt(start)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  await reader.disconnect();
  if (rows.size !== Number(BigInt(end) - BigInt(start))) throw Error('Non-contiguous offsets. Inspect manually.');
  const keep = [], ids = new Set(), workspaces = new Set(), currencies = {};
  let samples = 0;
  for (const message of rows.values()) {
    const event = JSON.parse(message.value.toString());
    const failure = String(message.headers.errorMessage);
    const recoverable = process.env.REPAIR_KIND === 'forecast-conflict'
      ? failure.includes('prisma.dealForecastState.upsert()') &&
        failure.includes('Transaction failed due to a write conflict or a deadlock') &&
        event.source === 'crm-service' && Number.isSafeInteger(event.payload?.dealVersion)
      : failure === 'Missing FX. Replay after rates are available.';
    if (!recoverable) {
      keep.push({ key: message.key, value: message.value, partition: 0,
        headers: { ...message.headers, priorDlqOffset: message.offset } });
      continue;
    }
    if (!event.eventId || !event.tenantId || !/^deal\.(created|updated|stage_changed|won|lost)$/.test(event.type) ||
        String(message.headers.originalTopic) !== 'nexus.crm.deals') throw Error('Unexpected envelope');
    const input = normalizeDealEvent(event.type, event.tenantId, event.payload, event.timestamp);
    if (!input && (event.payload.isWorkspaceSample || event.payload.tags?.includes('nexus:sample'))) {
      samples++;
      continue;
    }
    if (!input || (process.env.REPAIR_KIND === 'forecast-conflict' && input.sourceVersion == null)) {
      throw Error('Incomplete deal identity or version');
    }
    const id = event.tenantId + ':' + event.eventId;
    if (ids.has(id)) throw Error('Repeated event. Inspect before recovery.');
    ids.add(id);
    workspaces.add(event.tenantId);
    currencies[input.currency] = (currencies[input.currency] || 0) + 1;
    if (apply) await runWithTenant(event.tenantId, async () => {
      await service.apply(input);
      const stored = await prisma.dealForecastState.findFirst({
        where: { tenantId: input.tenantId, dealId: input.dealId },
      });
      if (!stored || (input.sourceVersion != null && (stored.sourceVersion ?? -1) < input.sourceVersion) ||
          (stored.pendingCurrency != null && stored.pendingAmount == null)) throw Error('Projection verification failed');
    });
  }
  console.log({ start, end, samples, workspaces: workspaces.size, projections: ids.size, currencies, retained: keep.length });
  if (apply && ids.size) {
    await producer.connect();
    if (await cursor() !== start) throw Error('Replay cursor changed');
    const transaction = await producer.transaction();
    try {
      if (keep.length) await transaction.send({ topic, messages: keep });
      await transaction.sendOffsets({ consumerGroupId: groupId, topics: [{ topic, partitions: [{ partition: 0, offset: end }] }] });
      await transaction.commit();
    } catch (error) {
      await transaction.abort();
      throw error;
    }
    // Group offset visibility can lag the transaction acknowledgement.
    // Never replay a committed transaction to resolve a stale read.
    const until = Date.now() + 15000;
    while (await cursor() !== end) {
      if (Date.now() >= until) throw Error('Verify the broker commit manually');
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    console.log('Verified cursor and forecast projections');
  }
} finally {
  await Promise.allSettled([reader.disconnect(), producer.disconnect(), admin.disconnect(), prisma.$disconnect()]);
}
