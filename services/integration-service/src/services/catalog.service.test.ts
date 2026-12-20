import { expect, it, vi } from 'vitest';
import type { IntegrationPrisma } from '../prisma.js';
import { createCatalogService } from './catalog.service.js';

it('returns a read-only catalog without querying connections while providers are disabled', async () => {
  const findMany = vi.fn();
  const db = { oAuthConnection: { findMany } } as unknown as IntegrationPrisma;
  const rows = await createCatalogService(db, false).listCatalog('a');
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every(c => !c.connected && !c.providersEnabled)).toBe(true);
  expect(findMany).not.toHaveBeenCalled();
});

it('uses only the caller’s connection rows and never falls back to querying all users', async () => {
  const findMany = vi.fn().mockResolvedValue([{ provider: 'google' }]);
  const db = { oAuthConnection: { findMany } } as unknown as IntegrationPrisma;
  const catalog = createCatalogService(db, true);
  expect((await catalog.listCatalog(undefined)).some(c => c.connected)).toBe(false);
  expect(findMany).not.toHaveBeenCalled();
  const rows = await catalog.listCatalog('a');
  expect(findMany).toHaveBeenCalledWith({ where: { userId: 'a' }, select: { provider: true } });
  expect(rows.some(c => c.connected && c.provider === 'google')).toBe(true);
  expect(rows.some(c => c.connected && c.provider !== 'google')).toBe(false);
});
