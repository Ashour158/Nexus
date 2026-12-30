import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cachedListRead, invalidateListCache } from './read-cache.js';

const store = vi.hoisted(() => new Map<string, unknown>());
const cache = vi.hoisted(() => ({
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  set: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
  invalidatePattern: vi.fn(),
}));
vi.mock('@nexus/cache', () => ({ getSharedCache: () => cache }));

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
  store.clear();
  vi.clearAllMocks();
});

it('invalidates every owner scope of one tenant and entity without scanning Redis', async () => {
  const load = vi.fn(async () => 'old');
  const read = (tenant: string, owner: string) => cachedListRead('account', tenant, { owner }, load);
  await read('a', 'one');
  await read('a', 'two');
  await read('b', 'one');
  await cachedListRead('deal', 'a', {}, load);
  load.mockResolvedValue('new');
  expect(await read('a', 'one')).toBe('old');
  await invalidateListCache('account', 'a');
  expect(await read('a', 'one')).toBe('new');
  expect(await read('a', 'two')).toBe('new');
  expect(await read('b', 'one')).toBe('old');
  expect(await cachedListRead('deal', 'a', {}, load)).toBe('old');
  expect(cache.invalidatePattern).not.toHaveBeenCalled();
});

it('does not revive a stale result filled after invalidation or generation eviction', async () => {
  await cachedListRead('lead', 'a', {}, async () => {
    await invalidateListCache('lead', 'a');
    return 'old';
  });
  expect(await cachedListRead('lead', 'a', {}, async () => 'new')).toBe('new');
  store.delete('crm:list-generation:lead:a');
  expect(await cachedListRead('lead', 'a', {}, async () => 'newest')).toBe('newest');
});

it('does not retry the factory on a cache or database failure', async () => {
  const load = vi.fn(async () => 'ok');
  cache.get.mockRejectedValueOnce(new Error('redis'));
  expect(await cachedListRead('account', 'a', {}, load)).toBe('ok');
  await invalidateListCache('account', 'a');
  cache.set.mockRejectedValueOnce(new Error('fill'));
  expect(await cachedListRead('account', 'a', {}, load)).toBe('ok');
  load.mockRejectedValueOnce(new Error('db'));
  await expect(cachedListRead('account', 'a', {}, load)).rejects.toThrow('db');
  expect(load).toHaveBeenCalledTimes(3);
});

it('does not attempt a localhost connection when Redis is not configured',async()=>{
  vi.stubEnv('REDIS_URL','');
  expect(await cachedListRead('contact','one',{},async()=>['owner'])).toEqual(['owner']);
  await invalidateListCache('contact','one');
  expect(cache.get).not.toHaveBeenCalled();
  expect(cache.set).not.toHaveBeenCalled();
});
