import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { NexusError, ServiceUnavailableError, ValidationError, type createRedisClient } from '@nexus/service-utils';
import { apiPrincipal } from '../api-tokens/plugin.js';
import { idempotencyKeyFrom } from './idempotency.js';
import { createFieldCrypto } from './crypto.js';

export type PublicRedis = Pick<ReturnType<typeof createRedisClient>, 'get' | 'set' | 'eval'>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ttl = 86400;

/** A single claim covers all pods. Cache encrypted results (including one-time
 * webhook secrets). An ambiguous downstream failure keeps the claim for review. */
export async function publicWrite(
  req: FastifyRequest, redis: PublicRedis | undefined, path: string, body: unknown,
  execute: (key: string) => Promise<unknown>,
) {
  const { tenantId, tokenId } = apiPrincipal(req);
  const key = idempotencyKeyFrom(req.headers);
  if (!key) throw new ValidationError('Idempotency-Key is required (1–200 characters)');
  const secret = process.env.INTEGRATION_ENCRYPTION_KEY ?? process.env.INTEGRATION_SECRET_KEY;
  if (!redis || !secret) throw new ServiceUnavailableError('Write deduplication');
  const crypto = createFieldCrypto(secret);
  const name = 'public-api:v1:' + digest([tenantId, tokenId, key]);
  const hash = digest([path, body]);
  const lock = JSON.stringify({ hash });
  if (!(await redis.set(name, lock, 'EX', ttl, 'NX'))) {
    const cached = JSON.parse(await redis.get(name) ?? '{}') as { hash?: string; result?: string };
    if (cached.hash !== hash) throw new NexusError('IDEMPOTENCY_CONFLICT', 'Use a fresh key for a different request', 409);
    if (!cached.result) throw new NexusError('IDEMPOTENCY_PENDING', 'Request pending or awaiting reconciliation', 409);
    return JSON.parse(crypto.decrypt(cached.result)) as unknown;
  }
  try {
    const data = await execute(key);
    if (data == null) throw new ServiceUnavailableError('Missing result from upstream');
    await redis.set(name, JSON.stringify({ hash, result: crypto.encrypt(JSON.stringify(data)) }), 'EX', ttl);
    return data;
  } catch (err) {
    // Definite rejections have no side effects and can be retried after correction.
    if (err instanceof NexusError && err.statusCode >= 400 && err.statusCode < 500) {
      await redis.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0", 1, name, lock);
    }
    throw err;
  }
}
