import { createRedisClient, type Redis } from './redis.js';

type Member = { tenantId: string; sub: string; accessVersion?: number; email?: string; type?: string };
let client: Redis | undefined;
function cache() {
  if (!process.env.REDIS_URL && !process.env.REDIS_SENTINEL_HOSTS) return;
  return client ??= createRedisClient({ commandTimeout: 500, maxRetriesPerRequest: 1 });
}
function keyOf(member: Member) {
  return 'nexus:user-access:' + JSON.stringify([member.tenantId, member.sub]);
}

// The database is authoritative. On eviction or a disconnected cache the signed
// token goes to the auth service for validation. Never cache a backend error.
export async function publishAccessState(member: Member, active: boolean, replace = false) {
  const redis = cache();
  if (!redis) return;
  const value = active ? String(member.accessVersion ?? 0) : 'disabled';
  if (replace) await redis.set(keyOf(member), value, 'EX', 30);
  else await redis.set(keyOf(member), value, 'EX', 30, 'NX');
}
export async function checkUserAccess(member: Member, authorization?: string) {
  if (member.type === 'mfa_challenge' || member.type === 'refresh') return false;
  // Tokens for internal service principals have neither a user email nor a
  // membership version. Older browser sessions predate accessVersion (v0).
  if (member.accessVersion === undefined && !member.email) return true;
  if (!authorization || !member.sub || !member.tenantId) return false;
  const value = await cache()?.get(keyOf(member)).catch(() => null);
  if (value != null) return value === String(member.accessVersion ?? 0);
  const base = process.env.AUTH_SERVICE_URL || 'http://auth-service:3000';
  const response = await fetch(new URL('/api/v1/auth/session-state',base), {
    headers: { authorization }, signal: AbortSignal.timeout(3000), redirect: 'error',
  });
  if (response.status === 401 || response.status === 403) return false;
  if (response.status !== 204) throw new Error('Cannot confirm account status');
  return true;
}
