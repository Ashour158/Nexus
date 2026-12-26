// A loopback-only Redis instance, dedicated to the CI process. No customer data.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRedisClient } from '../../packages/service-utils/dist/redis.js';
import { auditRecovery } from '../../packages/service-utils/dist/audit-recovery.js';
import { AuditTrail } from '../../packages/service-utils/dist/audit-trail.js';

assert.equal(process.env.NEXUS_DISPOSABLE_QA, '1');
assert.match(process.env.REDIS_URL ?? '', /^redis:\/\/127\.0\.0\.1:\d+$/);
assert.ok(!process.env.REDIS_SENTINEL_HOSTS);
const redis = createRedisClient();
const service = 'qa-' + randomUUID();
const secret = randomBytes(32).toString('hex');
const key = 'audit:retry:v1:' + service;
const make = () => auditRecovery(redis, service, secret);
const event = {
  id: randomUUID(), timestamp: new Date().toISOString(), action: 'post /accounts',
  resource: 'accounts', actorId: 'test-actor', actorType: 'user', tenantId: randomUUID(),
};
const records = new Map();
try {
  await redis.ping();
  const first = new AuditTrail({
    recovery: make(), autoDrain: false, publishTimeoutMs: 50,
    publisher: { publish: async (_topic, row) => {
      records.set(row.id, row);
      await new Promise(() => {});
    } },
  });
  const second = { ...event, id: randomUUID() };
  first.record(event);
  first.record(second);
  await first.close();
  assert.equal(await redis.zcard(key), 2);
  for (const encrypted of await redis.zrange(key, 0, -1)) {
    assert.ok(!encrypted.includes(event.tenantId));
    assert.ok(!encrypted.includes(event.actorId));
  }
  const replayed = [];
  const restart = () => new AuditTrail({
    recovery: make(), autoDrain: false, publisher: { publish: async (_topic, row) => {
      replayed.push(row.id);
      records.set(row.id, row);
    } },
  });
  const replicas = [restart(), restart()];
  await Promise.all(replicas.map(r => r.replay()));
  await Promise.all(replicas.map(r => r.close()));
  assert.deepEqual(replayed.sort(), [event.id, second.id].sort());
  assert.equal(records.size, 2);
  assert.deepEqual(records.get(event.id), event);
  assert.deepEqual(records.get(second.id), second);
  assert.equal(await redis.zcard(key), 0);

  // A crash after claim must leave a recoverable lease.
  const recovery = make();
  await recovery.save(event);
  const claimed = await recovery.claim(50);
  assert.ok(claimed);
  assert.equal(await make().claim(50), null);
  await new Promise(resolve => setTimeout(resolve, 75));
  const replacement = await make().claim(10000);
  assert.deepEqual(replacement?.event, event);
  await replacement.acknowledge();
  await recovery.save(event);
  await assert.rejects(auditRecovery(redis, service, secret + 'changed').claim(100));
  assert.equal(await redis.zcard(key), 1);
  console.log('PASS audit timeout, cold restart, replica exclusion, lease and authenticated decryption');
} finally {
  await redis.del(key);
  redis.disconnect();
}
