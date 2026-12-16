import { randomUUID } from 'node:crypto';
import type { createRedisClient } from '@nexus/service-utils';

export interface Decision {
  limit: number;
  remaining: number;
  allowed: boolean;
  resetSeconds: number;
}

export type TokenLimiter = (id: string) => Promise<Decision>;

// Redis supplies both the time and the serialization point across all replicas.
// A unique member counts two simultaneous requests at the same millisecond.
export const SLIDING_WINDOW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local duration = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - duration)
local n = redis.call('ZCARD', KEYS[1])
local accepted = 0
if n < limit then
  redis.call('ZADD', KEYS[1], now, ARGV[3])
  redis.call('PEXPIRE', KEYS[1], duration)
  accepted = 1
  n = n + 1
end
local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return {accepted, math.max(0, limit - n), math.ceil((tonumber(first[2]) + duration - now) / 1000)}
`;

export function slidingWindow(
  redis: Pick<ReturnType<typeof createRedisClient>, 'eval'>,
  limit = Number(process.env.PUBLIC_API_REQUESTS_PER_MINUTE ?? 300),
): TokenLimiter {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid PUBLIC_API_REQUESTS_PER_MINUTE');
  return async tokenId => {
    const result = await redis.eval(SLIDING_WINDOW, 1, 'nx:public:v1:limit:' + tokenId, '60000', String(limit), randomUUID());
    if (!Array.isArray(result) || result.length !== 3 || !result.every(Number.isSafeInteger)) {
      throw new Error('Invalid Redis limiter response');
    }
    return { allowed: result[0] === 1, limit, remaining: result[1], resetSeconds: result[2] };
  };
}
