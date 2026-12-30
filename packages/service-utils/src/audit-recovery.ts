import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { Redis } from './redis.js';
import type { AuditTrailEvent } from './audit-trail.js';

// A lease expires even when a publisher dies after the broker accepts the
// message. Replays keep the original ID, which is the AuditLog primary key.
const CLAIM = `
  local item = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1)[1]
  if not item then return nil end
  redis.call('ZADD', KEYS[1], ARGV[2], item)
  return item`;
const SAVE = `
  if redis.call('ZCARD', KEYS[1]) >= 5000 then return 0 end
  return redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])`;

export interface AuditRecovery {
  save(event: AuditTrailEvent): Promise<void>;
  claim(leaseMs: number): Promise<{ event: AuditTrailEvent; acknowledge(): Promise<void> } | null>;
}

export function auditCodec(bucket: string, secret: string) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'nexus-audit-v1', bucket, 32));
  const context = Buffer.from(bucket);
  return {
    seal(event: AuditTrailEvent) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(context);
      const body = Buffer.concat([cipher.update(JSON.stringify(event)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    open(value: string) {
      const packet = Buffer.from(value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12));
      decipher.setAAD(context);
      decipher.setAuthTag(packet.subarray(12, 28));
      const json = Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]);
      return JSON.parse(json.toString('utf8')) as AuditTrailEvent;
    },
  };
}

export function auditRecovery(redis: Pick<Redis, 'eval' | 'zrem'>, service: string, secret: string): AuditRecovery {
  const bucket = 'audit:retry:v1:' + service;
  const codec = auditCodec(bucket, secret);
  return {
    async save(event) {
      const value = codec.seal(event);
      if (value.length > 65536 || await redis.eval(SAVE, 1, bucket, Date.now(), value) !== 1) {
        throw new Error('Audit recovery capacity exceeded');
      }
    },
    async claim(leaseMs) {
      const now = Date.now();
      const value = await redis.eval(CLAIM, 1, bucket, now, now + leaseMs);
      if (typeof value !== 'string') return null;
      return {
        event: codec.open(value),
        async acknowledge() { await redis.zrem(bucket, value); },
      };
    },
  };
}
