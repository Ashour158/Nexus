import { Redis, RedisOptions } from 'ioredis';

export interface CreateRedisClientOptions {
  db?: number;
  maxRetriesPerRequest?: number | null;
  connectTimeout?: number;
  commandTimeout?: number;
  enableReadyCheck?: boolean;
}

/**
 * Every client the platform creates is bounded unless the caller says otherwise.
 *
 * ioredis queues a command while the connection is down, so the request awaiting
 * it waits for the connection attempt to give up. Measured on a closed port with
 * the bounds removed: an authenticated request answered after 10,527 ms, which is
 * ioredis's own 10 s connectTimeout - one request, ten seconds, on every request
 * of every service while Redis is down, because the auth JWKS read (token
 * verification, so every authenticated request), the feature-flag reads and the
 * rate-limit store all inherited this default. Ten seconds per request is a total
 * outage even though nothing technically never returns. `packages/cache` had the
 * right values at its own call site; this is that decision moved to the one place
 * every caller goes through.
 *
 * `commandTimeout` covers the case the other two cannot: a connection that is up
 * and stops answering. ioredis never retries a command it has already sent, so
 * `maxRetriesPerRequest` does not fire and the promise never settles. On a loaded
 * host an overloaded Redis, a long GC pause or a half-open socket all look like
 * that, and it is at least as likely as a clean refusal.
 *
 * 5000 ms, argued: every Redis command on a request path in this platform is O(1)
 * (INCR, GET, SET, SMEMBERS, one Lua EVAL for the login throttle), so 5 s is about
 * three orders of magnitude above a healthy p99 and leaves room for a cold cache or
 * a large SMEMBERS. It sits below the gateway's request budget, so a stuck Redis
 * surfaces as a real error instead of being cut off downstream, and it matches
 * connectTimeout so both bounds read the same. Anything slower than that on a
 * request path is a defect to find, not a latency to absorb.
 *
 * Both opt-outs are still passable and always win over these defaults, because a
 * default that silently overrode a caller's intent is worse than no default:
 * BullMQ needs `maxRetriesPerRequest: null`, and its blocking commands (BRPOPLPUSH
 * sits idle by design) need `commandTimeout: 0`. `packages/queue` sets both.
 */
export const DEFAULT_MAX_RETRIES_PER_REQUEST = 3;
export const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 5000;

export function createRedisClient(
  opts: CreateRedisClientOptions & Omit<RedisOptions, 'sentinels' | 'name'> = {}
): Redis {
  const {
    db,
    maxRetriesPerRequest = DEFAULT_MAX_RETRIES_PER_REQUEST,
    connectTimeout = DEFAULT_CONNECT_TIMEOUT_MS,
    commandTimeout = DEFAULT_COMMAND_TIMEOUT_MS,
    enableReadyCheck,
    ...rest
  } = opts;

  const baseOptions: RedisOptions = {
    db,
    maxRetriesPerRequest,
    connectTimeout,
    commandTimeout,
    enableReadyCheck,
    ...rest,
  };

  const sentinelHosts = process.env.REDIS_SENTINEL_HOSTS;
  if (sentinelHosts) {
    const sentinels = sentinelHosts.split(',').map((host) => {
      const [h, p] = host.trim().split(':');
      return { host: h, port: Number(p) || 26379 };
    });
    return new Redis({
      ...baseOptions,
      sentinels,
      name: 'mymaster',
    });
  }

  return new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', baseOptions);
}

export { Redis };
