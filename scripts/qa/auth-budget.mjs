// Run from the repository root after building service-utils, with a disposable Redis.
// Use a unique synthetic tenant so repeated runs cannot share a bucket.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../../packages/service-utils/dist/server.js';

assert.ok(process.env.REDIS_URL && process.env.NEXUS_DISPOSABLE_QA === '1');
process.env.RATE_LIMIT_MAX = '3';
process.env.RATE_LIMIT_WINDOW = '1 minute';
const services = [];
const path = '/qa-rate/probe';
const headers = { 'x-tenant-id': randomUUID() };
async function probe(name) {
  const app = await createService({
    name, port: 0, jwtSecret: randomUUID() + randomUUID(),
    corsOrigins: ['http://localhost:3000'], publicPrefixes: ['/qa-rate'],
  });
  services.push(app);
  app.get(path, async () => ({ ok: true }));
  await app.ready();
  await app.inject({ method: 'GET', url: path, headers: { 'x-tenant-id': randomUUID() } });
  return async () => (await app.inject({ method: 'GET', url: path, headers })).statusCode;
}

try {
  const crm = await probe('crm-service');
  const auth = await probe('auth-service');
  const replica = await probe('auth-service');
  // A cold limiter fails open while establishing its Redis connection.
  await new Promise(resolve => setTimeout(resolve, 1500));
  for (let i = 0; i < 3; i++) assert.equal(await crm(), 200);
  assert.equal(await crm(), 429);
  assert.equal(await auth(), 200, 'CRM traffic consumed the auth quota');
  assert.equal(await replica(), 200);
  assert.equal(await auth(), 200);
  assert.equal(await replica(), 429, 'Auth replicas must share one quota');
  console.log('PASS independent auth budget and shared replica ceiling');
} finally {
  await Promise.all(services.map(app => app.close()));
}
