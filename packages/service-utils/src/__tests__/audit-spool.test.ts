import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { auditSpool } from '../audit-spool.js';
import { auditEventsTotal, AuditTrail, type AuditTrailEvent } from '../audit-trail.js';
import { createService } from '../server.js';

const secret = randomBytes(32).toString('hex');
const event: AuditTrailEvent = {
  id: 'stable-id', tenantId: 'workspace', action: 'post /orders',
  actorId: 'private-seller', actorType: 'user', resource: 'orders',
  timestamp: '2026-12-26T12:00:00.000Z',
};
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'audit-spool-')); });
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('syncs encrypted state before returning HTTP success and recovers without Redis after restart', async () => {
  vi.stubEnv('AUDIT_SPOOL_DIR', root);
  vi.stubEnv('AUDIT_RECOVERY_KEY', secret);
  vi.stubEnv('AUDIT_TRAIL', 'true');
  vi.stubEnv('REDIS_URL', undefined);
  const name = 'orders-service';
  const publish = vi.fn().mockRejectedValue(new Error('broker offline'));
  const app = await createService({
    name, port: 0, jwtSecret: secret, corsOrigins: ['http://localhost:3000'],
    publicPrefixes: ['/api/v1/public'], auditPublisher: { publish },
  });
  app.post('/api/v1/public/orders', async () => ({ ok: true }));
  try {
    const response = await app.inject({ url: '/api/v1/public/orders', method: 'POST', payload: { note: 'sensitive' } });
    expect(response.statusCode).toBe(200);
    expect(await readdir(join(root, name))).toHaveLength(1);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  } finally { await app.close(); }

  const prior = publish.mock.calls[0]![1];
  const slot = join(root, name, (await readdir(join(root, name)))[0]!);
  const raw = await readFile(join(slot, (await readdir(slot))[0]!), 'utf8');
  expect(raw).not.toContain(prior.id);
  expect(raw).not.toContain('orders');
  expect(JSON.stringify(prior)).not.toContain('sensitive');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 120_000);
  const recovered = vi.fn().mockResolvedValue(undefined);
  const restarted = new AuditTrail({
    spool: await auditSpool(root, name, secret), publisher: { publish: recovered }, autoDrain: false,
  });
  await restarted.replay();
  await restarted.replay();
  await restarted.close();
  expect(recovered).toHaveBeenCalledOnce();
  expect(recovered.mock.calls[0]![1]).toEqual(prior);
  expect(await readdir(join(root, name))).toHaveLength(0);
}, 30_000);

it('does not let the former owner delete a renewed lease after an ambiguous broker ACK', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const first = await auditSpool(root, 'crm', secret);
  const second = await auditSpool(root, 'crm', secret);
  await first.save(event);
  const claims = await Promise.all([first.claim(1000), second.claim(1000)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  vi.setSystemTime(Date.now() + 1001);
  const renewed = await second.claim(1000);
  expect(renewed?.event).toEqual(event);
  await expect(claims.find(Boolean)!.acknowledge()).rejects.toThrow();
  await renewed!.acknowledge();
  expect(await first.claim(1000)).toBeNull();
});

it('rejects missing keys and retains unreadable ciphertext for the correct key', async () => {
  await expect(auditSpool(root, 'crm', undefined)).rejects.toThrow();
  await expect(auditSpool(root, '../crm', secret)).rejects.toThrow();
  const original = await auditSpool(root, 'crm', secret);
  await original.save(event);
  vi.useFakeTimers({ toFake: ['Date'] });
  const wrong = await auditSpool(root, 'crm', secret + 'wrong');
  await expect(wrong.claim(1000)).rejects.toThrow();
  vi.setSystemTime(Date.now() + 1001);
  expect((await original.claim(1000))?.event).toEqual(event);
});

it('counts disk exhaustion and ultimate loss when Redis and the broker also fail', async () => {
  const spool = await auditSpool(root, 'crm', secret, 1);
  await spool.save(event);
  const offline = vi.fn().mockRejectedValue(new Error('unavailable'));
  const trail = new AuditTrail({
    spool, publisher: { publish: offline }, autoDrain: false,
    recovery: { save: offline, claim: async () => null },
  });
  const errors = async () => (await auditEventsTotal.get()).values
    .find(row => row.labels.outcome === 'spool_write_error')?.value ?? 0;
  const before = await errors();
  await trail.record({ ...event, id: 'overflow' });
  await trail.close();
  expect(await errors()).toBe(before + 1);
  expect(trail.stats().failed).toBe(1);
  expect((await spool.claim(1000))?.event).toEqual(event);
});

it('bounds recovery to 100 records per pass while the Redis retry store is offline', async () => {
  const acknowledge = vi.fn().mockResolvedValue(undefined);
  const publish = vi.fn().mockResolvedValue(undefined);
  const trail = new AuditTrail({
    autoDrain: false, publisher: { publish },
    spool: { save: vi.fn(), claim: async () => ({ event, acknowledge }) },
    recovery: { save: vi.fn(), claim: async () => { throw new Error('Redis offline'); } },
  });
  await Promise.all([trail.replay(), trail.replay()]);
  await trail.close();
  expect(acknowledge).toHaveBeenCalledTimes(100);
  expect(publish).toHaveBeenCalledTimes(100);
});
