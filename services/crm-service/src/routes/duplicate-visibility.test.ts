import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerContactsRoutes } from './contacts.routes.js';
import { readableDuplicates } from '../lib/readable-duplicates.js';

vi.mock('../lib/access-context.js', () => ({ resolveSubordinateIds: async () => new Set() }));
vi.mock('../lib/sharing.js', () => ({
  filterReadableRecords: async (_db: unknown, _tenant: string, _user: unknown, _module: string, rows: { ownerId: string }[]) =>
    rows.filter(row => row.ownerId === 'self'),
}));

describe('duplicate visibility', () => {
  it.each(['contact', 'lead'])('blocks %s before lookup when only the other grant is present', async type => {
    const app = Fastify();
    const findMany = vi.fn();
    app.addHook('onRequest', async req => {
      req.user = { sub: 'self', tenantId: 'tenant', permissions: [
        type === 'contact' ? PERMISSIONS.LEADS.READ : PERMISSIONS.CONTACTS.READ,
      ] } as never;
    });
    await registerContactsRoutes(app, { lead: { findMany }, contact: { findMany } } as never, {} as never);
    try {
      const response = await app.inject({ url: '/api/v1/duplicates/check?type=' + type + '&email=test@example.test' });
      expect(response.statusCode).toBe(403);
      expect(findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['contact', 'lead', 'account'] as const)('returns only readable %s cards', async module => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'a', ownerId: 'self' }, { id: 'b', ownerId: 'other' }]);
    const cards = [{ id: 'b' }, { id: 'a' }, { id: 'deleted' }];
    const result = await readableDuplicates({ [module]: { findMany } } as never, { tenantId: 'tenant' } as never, module, cards);
    expect(findMany).toHaveBeenCalledWith({ where: { tenantId: 'tenant', deletedAt: null, id: { in: ['b', 'a', 'deleted'] } } });
    expect(result).toEqual([{ id: 'a' }]);
  });
});
