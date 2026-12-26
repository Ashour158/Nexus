import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerAccountsRoutes } from './accounts.routes.js';

vi.mock('../lib/team-resolver.js', () => ({
  resolveTeamMemberIds: async () => ['seller', 'report'],
}));

const id = 'c123456789012345678901234';

async function fixture(permission: string, ownerId: string, accessLevel: string, hierarchy = true) {
  const app = Fastify();
  const shares: { recordId: string; granteeType: string; granteeId: string; accessLevel: string }[] = [];
  const prisma = {
    account: { findFirst: vi.fn(async () => ({ id, ownerId, territoryId: 'north', name: 'Clinic', internalNotes: 'private' })) },
    orgWideDefault: { findFirst: async () => ({ accessLevel, grantHierarchyAccess: hierarchy }) },
    sharingRule: { findMany: async () => [] },
    manualShare: { findMany: vi.fn(async () => shares) },
    fieldPermission: { findMany: vi.fn(async () =>
      ['id', 'ownerId', 'territoryId', 'internalNotes'].map(field => ({ field, canRead: false }))) },
  };
  app.addHook('onRequest', async request => {
    request.user = { sub: 'seller', tenantId: 'tenant', roles: ['SALES_REP'], permissions: [permission] } as never;
  });
  await registerAccountsRoutes(app, prisma as never, {} as never);
  return { app, shares, prisma, get: () => app.inject({ method: 'GET', url: '/api/v1/accounts/' + id }) };
}

describe('account detail ownership, sharing and field masking', () => {
  it.each([
    ['accounts:read:own', 'other', 'PUBLIC_READ_WRITE', true, 403],
    ['accounts:read:own', 'report', 'PRIVATE', true, 403],
    ['accounts:read:own', 'seller', 'PRIVATE', false, 200],
    ['accounts:read:team', 'other', 'PUBLIC_READ', true, 403],
    ['accounts:read:team', 'report', 'PRIVATE', true, 200],
    ['accounts:read:team', 'report', 'PRIVATE', false, 403],
    ['accounts:read', 'other', 'PUBLIC_READ', false, 200],
    ['accounts:read', 'other', 'PRIVATE', false, 403],
  ] as const)('%s, owner %s, %s, hierarchy %s returns %s', async (permission, owner, level, hierarchy, status) => {
    const { app, get, prisma } = await fixture(permission, owner, level, hierarchy);
    try {
      const result = await get();
      expect(result.statusCode).toBe(status);
      expect(prisma.account.findFirst).toHaveBeenCalledWith({ where: { id, tenantId: 'tenant', deletedAt: null } });
      expect(prisma.manualShare.findMany).toHaveBeenCalledTimes(1);
      if (status === 200) expect(result.json().data).toEqual({ name: 'Clinic' });
      else expect(prisma.fieldPermission.findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([['USER', 'seller'], ['ROLE', 'SALES_REP']])('honours and revokes an explicit %s share even with masked ID', async (granteeType, granteeId) => {
    const { app, get, shares } = await fixture('accounts:read:own', 'other', 'PRIVATE');
    try {
      shares.push({ recordId: id, granteeType, granteeId, accessLevel: 'READ' });
      const granted = await get();
      expect(granted.statusCode).toBe(200);
      expect(granted.json().data).toEqual({ name: 'Clinic' });
      shares.length = 0;
      expect((await get()).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
