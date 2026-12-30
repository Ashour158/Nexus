// Restore only an expired forecast recovery acknowledgement. No publishing,
// forecast writes or plan retries. Supply broker batch metadata, never message bodies.
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
const topic = 'nexus.crm.deals.dlq';
const groupId = 'dlq-replay-' + topic;

export function marker(dump) {
  const lines = dump.split('\n');
  const batches = lines.filter(line => line.includes('baseOffset:')).map(line =>
    Object.fromEntries(Array.from(line.matchAll(/(\w+): (\S+)/g), m => [m[1], m[2]])));
  const controls = batches.filter(b => b.isControl === 'true');
  assert.equal(controls.length, 1, 'Expected one recovery transaction');
  const end = controls[0];
  const batch = batches[batches.indexOf(end) - 1];
  assert(batch?.isControl === 'false' && batch.isTransactional === 'true' &&
    end.isTransactional === 'true' && batch.producerId === end.producerId &&
    batch.producerEpoch === end.producerEpoch && Number(batch.producerId) >= 0 &&
    Number(batch.producerEpoch) >= 0, 'Unverified producer');
  const first = Number(batch.baseOffset);
  const stop = Number(end.baseOffset);
  assert(Number.isSafeInteger(first) && first > 0 && first < stop && stop <= 2000 &&
    Number(batch.lastOffset) === stop - 1 && Number(batch.count) === stop - first &&
    end.baseOffset === end.lastOffset && end.count === '1', 'Unverified offset range');
  assert(lines.some(line => line.includes('offset: ' + stop + ' ') &&
    /endTxnMarker: COMMIT\b/.test(line)), 'Missing commit marker');
  return { first, stop, producer: batch.producerId, epoch: batch.producerEpoch };
}

export async function verify({ data, transaction, read, normalize }) {
  const { first, stop } = transaction;
  const rows = new Map(data.map(m => [Number(m.offset), m]));
  assert(rows.size === stop && data.length === stop, 'Incomplete range');
  const digest = createHash('sha256').update(JSON.stringify(transaction));
  const preserved = new Set();
  const seen = new Set();
  let covered = 0;
  let samples = 0;
  const workspaces = new Set();
  const deals = new Set();
  const pending = new Set();
  for (let pos = 0; pos < stop; pos++) {
    const m = rows.get(pos);
    assert(m?.value && String(m.headers.originalTopic) === 'nexus.crm.deals', 'Source missing');
    digest.update(JSON.stringify([m.offset, m.key, m.headers, m.value]));
    if (pos < first) continue;
    const prior = String(m.headers.priorDlqOffset);
    assert(/^(0|[1-9][0-9]*)$/.test(prior), 'Missing prior position');
    const from = Number(prior);
    const original = rows.get(from);
    assert(original && from < first && !preserved.has(from), 'Invalid retained record');
    assert(isDeepStrictEqual(m.value, original.value), 'Retained value mismatch');
    assert(isDeepStrictEqual(m.key, original.key), 'Retained key mismatch');
    for (const [key, value] of Object.entries(original.headers)) {
      assert(isDeepStrictEqual(m.headers[key], value), 'Retained metadata mismatch');
    }
    preserved.add(from);
  }
  for (let pos = 0; pos < first; pos++) {
    const m = rows.get(pos);
    if (preserved.has(pos)) continue;
    assert(String(m.headers.errorMessage) === 'Missing FX. Replay after rates are available.',
      'Unaccounted failure');
    const e = JSON.parse(m.value.toString());
    assert(e.eventId && e.tenantId && /^deal\.(created|updated|won|lost|stage_changed)$/.test(e.type),
      'Invalid event identity');
    const key = JSON.stringify([e.tenantId, e.eventId]);
    assert(!seen.has(key), 'Duplicate source identity');
    seen.add(key);
    const input = normalize(e.type, e.tenantId, e.payload, e.timestamp);
    if (!input) {
      assert(e.payload.isWorkspaceSample === true ||
        (e.type === 'deal.created' && e.payload.tags?.includes('nexus:sample') &&
          e.payload.ownerId && (e.payload.dealId || e.payload.id)), 'Missing projection input');
      samples++;
      continue;
    }
    const stored = await read(input);
    assert(stored && stored.tenantId === e.tenantId && stored.dealId === input.dealId &&
      Number.isSafeInteger(input.sourceVersion) && Number.isSafeInteger(stored.sourceVersion) &&
      stored.sourceVersion >= input.sourceVersion, 'Projection not verified');
    assert((stored.pendingCurrency == null) === (stored.pendingAmount == null),
      'Incomplete pending conversion');
    workspaces.add(e.tenantId);
    const id = JSON.stringify([e.tenantId, input.dealId]);
    deals.add(id);
    if (stored.pendingCurrency != null) pending.add(id);
    covered++;
  }
  assert(covered > 0 && covered + samples + preserved.size === first);
  return { offset: String(first), marker: stop, receipt: digest.digest('hex'), covered, samples,
    preserved: preserved.size, workspaces: workspaces.size, deals: deals.size, pending: pending.size };
}

export async function restore(proof, reviewed, inspect, write) {
  if (!reviewed) return;
  assert.equal(reviewed, proof.receipt, 'Review a fresh receipt');
  const current = await inspect();
  assert(!current.active && current.cursor === '-1' && current.low === '0' &&
    BigInt(current.high) > BigInt(proof.marker), 'Position changed or replay worker active');
  await write(proof.offset);
  assert.equal((await inspect()).cursor, proof.offset, 'Verify the broker position before retrying');
}

async function main() {
  const transaction = marker(process.env.BROKER_BATCH_METADATA ?? '');
  const { Kafka } = await import('kafkajs');
  const { runWithTenant } = await import('@nexus/service-utils/request-context');
  const { getPrisma } = await import('./dist/prisma.js');
  const { normalizeDealEvent } = await import('./dist/services/forecast-rollup.service.js');
  const db = getPrisma();
  const kafka = new Kafka({ brokers: process.env.KAFKA_BROKERS.split(','), logLevel: 0 });
  const admin = kafka.admin();
  const reader = kafka.consumer({ groupId: 'forecast-proof-' + Date.now(), retry: { retries: 0 } });
  async function inspect() {
    const partitions = await admin.fetchTopicOffsets(topic);
    assert.equal(partitions.length, 1);
    const { low, high } = partitions[0];
    const { groups } = await admin.describeGroups([groupId]);
    const [positions] = await admin.fetchOffsets({ groupId, topics: [topic] });
    return { low, high, cursor: positions.partitions[0].offset, active: groups.some(g => g.members.length) };
  }
  try {
    await admin.connect();
    const state = await inspect();
    assert(!state.active && state.low === '0' && state.cursor === '-1', 'Expected expired position');
    await reader.connect();
    await reader.subscribe({ topic, fromBeginning: true });
    const records = new Map();
    await reader.run({ autoCommit: false, eachMessage: async ({ message }) => {
      if (BigInt(message.offset) < BigInt(transaction.stop)) records.set(message.offset, message);
    } });
    const deadline = Date.now() + 30000;
    while (records.size < transaction.stop && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
    }
    await reader.disconnect();
    const proof = await verify({
      transaction, data: [...records.values()], normalize: normalizeDealEvent,
      read: ({ tenantId, dealId }) => runWithTenant(tenantId, async () =>
        await db.dealForecastState.findFirst({ where: { tenantId, dealId } })),
    });
    console.log(JSON.stringify(proof));
    await restore(proof, process.env.REVIEWED_FORECAST_RECEIPT, inspect, async offset => {
      await admin.setOffsets({ groupId, topic, partitions: [{ partition: 0, offset }] });
    });
    console.log('Verified broker position', (await inspect()).cursor);
  } finally {
    await Promise.allSettled([reader.disconnect(), admin.disconnect(), db.$disconnect()]);
  }
}
if (process.argv[2] === '--pilot-forecast') await main();
