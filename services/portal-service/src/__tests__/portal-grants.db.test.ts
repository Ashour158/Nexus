import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/portal-client/index.js';
import { createPortalAccountService } from '../services/portal-account.service.js';
import { createPortalSelfServiceService } from '../services/portal-selfservice.service.js';

const url = process.env.NEXUS_TEST_PORTAL_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_portal_service|nexus_portal)$/.test(target.pathname)) {
    throw new Error('Expected a local portal test database');
  }
}

it.skipIf(!url)('blocks support-only commerce and keeps restrictions after revoking the last invoice grant', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = Object.assign(raw, { $read: raw });
  const tenantId = randomUUID();
  const account = createPortalAccountService(db, db);
  const self = createPortalSelfServiceService(db);
  const signup = async (portalRole: string) => {
    const user = await account.inviteUser(tenantId, 'admin', { email: portalRole + '@example.test', accountId: 'a', portalRole });
    const acceptedAt = new Date();
    await db.portalUser.update({ where: { id: user.id }, data: { status: 'ACTIVE', acceptedAt } });
    return { tid: tenantId, acc: 'a', sub: user.id, exp: 9999999999, activation: acceptedAt.getTime() };
  };
  try {
    const buyer = await signup('customer');
    const support = await signup('support');
    const fetch = vi.fn(async () => Response.json({ data: [{ id: 'i1' }, { id: 'i2' }] }));
    vi.stubGlobal('fetch', fetch);
    // Existing accounts retain their default until a grant is created.
    expect(await account.listInvoices(buyer)).toEqual([{ id: 'i1' }, { id: 'i2' }]);
    expect(await account.listInvoices({ ...buyer, exp: 1 })).toEqual([]);
    expect(await account.listTickets({ ...support, acc: 'other' })).toEqual([]);
    expect(await account.listTickets(support)).toHaveLength(2);
    fetch.mockClear();
    const grant = await self.grantShare(tenantId, 'admin', { accountId: 'a', recordId: 'i1', recordType: 'invoice', permission: 'VIEW' });
    expect(await account.listInvoices(buyer)).toEqual([{ id: 'i1' }]);
    expect(await account.listInvoices(support)).toEqual([]);
    expect(await account.listOrders(support)).toEqual([]);
    expect(await account.listQuotes(support)).toEqual([]);
    expect(await self.sharesForSession(support)).toEqual([]);
    expect((await account.acceptQuote(support, 'q1')).ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    await self.revokeShare(tenantId, grant.id);
    expect(await account.listInvoices(buyer)).toEqual([]);
    expect(await self.sharesForSession(buyer)).toEqual([]);
    const expired = await account.inviteUser(tenantId, 'admin', { email: 'expired@example.test', accountId: 'a' });
    await db.portalUser.update({ where: { id: expired.id }, data: { inviteExpiresAt: new Date(0) } });
    expect(await account.acceptInvite(expired.inviteToken, 'A-safe-test-credential!')).toMatchObject({ ok: false, code: 'EXPIRED' });
    await account.disableUser(tenantId, support.sub);
    expect(await account.listTickets(support)).toEqual([]);
    const renewed = await account.inviteUser(tenantId, 'admin', { email: 'support@example.test', accountId: 'a', portalRole: 'support' });
    expect(renewed.id).toBe(support.sub);
    expect((await account.acceptInvite(renewed.inviteToken, 'A-safe-test-credential!')).ok).toBe(true);
    expect((await account.acceptInvite(renewed.inviteToken, 'A-safe-test-credential!')).ok).toBe(false);
    expect(await account.listTickets(support)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    await raw.portalShare.deleteMany({ where: { tenantId } });
    await raw.portalUser.deleteMany({ where: { tenantId } });
    await raw.$disconnect();
  }
});
