// Loaded over stdin only in scripts/qa/audit-spool-drill.sh. Simulate a
// committed Kafka record whose acknowledgement is lost, followed by a second
// mutation before the publisher recovers. The broker spy stores only IDs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createService } from '/app/packages/service-utils/dist/server.js';
import { auditEventsTotal } from '/app/packages/service-utils/dist/audit-trail.js';

assert.equal(process.getuid(), 1001);
assert.ok(Object.values(networkInterfaces()).flat().every(address => address.internal));
assert.ok(!process.env.REDIS_URL && !process.env.KAFKA_BROKERS);
const root = '/var/lib/nexus/audit-spool';
assert.equal(process.env.AUDIT_SPOOL_DIR, root);
const name = 'spool-proof';
const directory = root + '/' + name;
const ledger = root + '/accepted-id';
const phase = process.env.DRILL_PHASE;
assert.ok(['write', 'recover'].includes(phase));
const recovered = new Map();
let accepted = phase === 'recover' ? readFileSync(ledger, 'utf8') : null;
let attempts = 0;
const delivered = new Set(accepted ? [accepted] : []);
const auditPublisher = {
  async publish(topic, event) {
    assert.equal(topic, 'nexus.compliance.audit');
    assert.equal(event.action, 'post /probe/orders/:id');
    assert.ok(event.id && ['first', 'second'].includes(event.resourceId));
    assert.ok(!JSON.stringify(event).includes('private-note'));
    if (phase === 'write') {
      assert.equal(event.resourceId, 'first');
      writeFileSync(ledger, event.id, { flag: 'wx', mode: 0o600, flush: true });
      accepted = event.id;
      // No ACK. The process is terminated before its deadline.
      await new Promise(() => {});
    }
    attempts++;
    recovered.set(event.resourceId, event.id);
    delivered.add(event.id);
  },
};
const app = await createService({
  name, port: 0, jwtSecret: randomBytes(32).toString('hex'), corsOrigins: [],
  publicPrefixes: ['/probe/'], auditPublisher,
});
app.post('/probe/orders/:id', async () => ({ ok: true }));
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const pending = () => readdirSync(directory);
async function until(predicate) {
  const end = Date.now() + 55000;
  while (!predicate()) {
    if (Date.now() > end) throw Error('Timed out waiting for durable audit evidence');
    await sleep(100);
  }
}
async function post(id, count) {
  const res = await fetch(origin + '/probe/orders/' + id, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ notes: 'private-note' }), signal: AbortSignal.timeout(10000),
  });
  assert.equal(res.status, 200);
  assert.equal(pending().length, count);
  for (const slot of pending()) {
    const path = directory + '/' + slot;
    const entries = readdirSync(path);
    assert.equal(entries.length, 1);
    assert.match(entries[0], /^(ready|lease-)/);
    // The first slot may be atomically renamed from ready to leased while
    // the HTTP client is inspecting it. Both slots are stable on response 2.
    if (count === 1) continue;
    const packet = readFileSync(path + '/' + entries[0], 'utf8');
    assert.ok(packet.length > 40 && !packet.includes('/probe/orders'));
  }
}
if (phase === 'write') {
  await post('first', 1);
  await until(() => accepted);
  await post('second', 2);
  console.log('Verified two HTTP responses with two durable audit entries and no broker ACK');
  // Deliberately omit app.close() so recovery cannot rely on shutdown hooks.
  process.exit(0);
}
await until(() => recovered.size === 2 && pending().length === 0);
await app.close();
assert.equal(attempts, 2);
assert.equal(recovered.get('first'), accepted);
assert.notEqual(recovered.get('second'), accepted);
assert.equal(delivered.size, 2);
const outcomes = (await auditEventsTotal.get()).values;
assert.equal(outcomes.find(row => row.labels.outcome === 'spool_published')?.value, 2);
assert.ok(!outcomes.some(row => /error|dropped|failed|timed_out/.test(row.labels.outcome) && row.value));
console.log('PASS audit restart, stable replay IDs, two distinct deliveries and zero pending slots');
