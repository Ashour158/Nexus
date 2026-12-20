/**
 * The public portal surfaces, driven as an anonymous caller against a real
 * database as the non-owner application role.
 *
 * WHAT THIS PROVES, PER ROUTE
 *   - a real customer's link works: GET /portal/:token returns the row the token
 *     names, with the tenant that row carries;
 *   - a bogus token gets nothing (404), and an expired one gets nothing;
 *   - a second tenant's valid token still works, so the pin is a credential check
 *     and not a blanket denial;
 *   - the pin admits nothing when the setting is absent, empty, or does not match;
 *   - NEGATIVE CONTROL: drop the pin and the valid-token case fails, which is what
 *     proves the pin (and not something else) is what makes the route work.
 *
 * Everything goes through HTTP on the real app with the real Prisma client and
 * real SQL. The only direct database access is setup/teardown, the assertions about
 * what the policies admit, and the negative control that drops a policy.
 */

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { expectPinContract } from '@nexus/service-utils/testing';
import { findPortalTokenByToken } from '../lib/pinned-lookup.js';
import {
  buildPortalApp,
  describeWithDb,
  jwtFor,
  PORTAL_APP_URL,
  resetPortalDb,
  rowsVisibleWithSetting,
  TENANT_A,
  TENANT_B,
  type PortalTestApp,
} from './support/public-app.js';
import { hashPassword, signPortalSession } from '../lib/portal-auth.js';

const PORTAL_TOKEN_SETTING = 'app.portal_token';

describeWithDb('public portal surfaces under row-level security', PORTAL_APP_URL, () => {
  let ctx: PortalTestApp;

  beforeAll(async () => {
    // Only finance is external to the portal database. Return a quote only
    // when the forwarded tenant matches the one encoded in its fixture ID.
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const tenant = new Headers(init?.headers).get('x-tenant-id');
      if (!tenant || ![TENANT_A, TENANT_B].includes(tenant) ||
          !new URL(url).pathname.split('/').includes(`quote-${tenant}`)) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith('/decision')) {
        const decision = JSON.parse(String(init?.body)).decision;
        return Response.json({ success: true, data: { status: decision === 'accept' ? 'ACCEPTED' : 'REJECTED' } });
      }
      return Response.json({ success: true, data: {
        id: `quote-${tenant}`, status: 'SENT', version: 1, currency: 'EGP', total: 100, subtotal: 100,
        lineItems: [{ name: 'Renewal', quantity: 1, unitPrice: 100, total: 100 }],
      } });
    });
    ctx = await buildPortalApp();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await ctx.close();
  });

  beforeEach(async () => {
    await resetPortalDb(ctx.owner);
  });

  // ── setup helpers (owner connection: bypasses policies) ───────────────────
  async function seedToken(tenantId: string, overrides: Record<string, unknown> = {}) {
    return ctx.owner.portalToken.create({
      data: {
        tenantId,
        token: `tok-${tenantId}-${Math.random().toString(36).slice(2, 10)}`,
        entityType: 'QUOTE', quoteVersion: 1, quoteStatus: 'SENT',
        entityId: `quote-${tenantId}`,
        createdBy: 'user-1',
        expiresAt: new Date(Date.now() + 86_400_000),
        ...overrides,
      },
    });
  }

  async function seedPortalUser(tenantId: string, email: string, overrides: Record<string, unknown> = {}) {
    return ctx.owner.portalUser.create({
      data: {
        tenantId,
        accountId: `acct-${tenantId}`,
        email,
        name: 'Portal Person',
        passwordHash: hashPassword('correct-horse-battery'),
        status: 'ACTIVE',
        isActive: true,
        ...overrides,
      },
    });
  }

  // ── the share link ────────────────────────────────────────────────────────
  it('serves a share link to an anonymous caller, and to a second tenant', async () => {
    const tokenA = await seedToken(TENANT_A);
    const tokenB = await seedToken(TENANT_B);
    const expired = await seedToken(TENANT_A, { expiresAt: new Date(Date.now() - 60_000) });

    // A real customer clicks a real link, with no Authorization header at all.
    const a = await ctx.app.inject({ method: 'GET', url: `/portal/${tokenA.token}` });
    expect(a.statusCode).toBe(200);
    expect(a.json().data).toMatchObject({
      token: tokenA.token,
      entityType: 'QUOTE',
      entityId: `quote-${TENANT_A}`,
    });

    // A second tenant's valid token still works: the pin is not tenant-A-specific.
    const b = await ctx.app.inject({ method: 'GET', url: `/portal/${tokenB.token}` });
    expect(b.statusCode).toBe(200);
    expect(b.json().data).toMatchObject({ token: tokenB.token, entityId: `quote-${TENANT_B}` });

    // A token nobody issued gets nothing.
    const bogus = await ctx.app.inject({ method: 'GET', url: '/portal/tok-not-a-real-token' });
    expect(bogus.statusCode).toBe(404);

    // So does an expired one.
    const gone = await ctx.app.inject({ method: 'GET', url: `/portal/${expired.token}` });
    expect(gone.statusCode).toBe(404);

    // The view was recorded against the token's own tenant, not a default.
    const audits = await ctx.owner.portalAuditLog.findMany({ where: { action: 'viewed' } });
    expect(audits.map((row) => row.tenantId).sort()).toEqual([TENANT_A, TENANT_B]);
  });

  it('admits nothing when the token setting is absent, empty or wrong', async () => {
    const tokenA = await seedToken(TENANT_A);
    const countSql = 'SELECT count(*) FROM "PortalToken"';

    // Absent: this is the state every public route was in before the pins existed.
    expect(await rowsVisibleWithSetting(ctx.prisma, PORTAL_TOKEN_SETTING, null, countSql)).toBe(0);
    // Empty: NULLIF is what makes this 0 rather than "rows whose token is empty".
    expect(await rowsVisibleWithSetting(ctx.prisma, PORTAL_TOKEN_SETTING, '', countSql)).toBe(0);
    // Wrong value.
    expect(await rowsVisibleWithSetting(ctx.prisma, PORTAL_TOKEN_SETTING, 'tok-wrong', countSql)).toBe(0);
    // The token that names the row: exactly one row.
    expect(await rowsVisibleWithSetting(ctx.prisma, PORTAL_TOKEN_SETTING, tokenA.token, countSql)).toBe(1);
  });

  it('records an accept, and refuses the opposite decision afterwards', async () => {
    const tokenA = await seedToken(TENANT_A);

    const accepted = await ctx.app.inject({ method: 'POST', url: `/portal/${tokenA.token}/accept` });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().data).toMatchObject({ accepted: true });

    const audit = await ctx.owner.portalAuditLog.findFirst({
      where: { token: tokenA.token, action: 'accepted' },
    });
    expect(audit?.tenantId).toBe(TENANT_A);

    const rejected = await ctx.app.inject({
      method: 'POST',
      url: `/portal/${tokenA.token}/reject`,
      payload: { reason: 'changed my mind' },
    });
    expect(rejected.statusCode).toBe(409);

    const bogus = await ctx.app.inject({ method: 'POST', url: '/portal/tok-nope/accept' });
    expect(bogus.statusCode).toBe(404);
  });

  // ── portal-user login (the one pre-tenant credential lookup) ──────────────
  it('logs a portal user in with no tenant in the request', async () => {
    await seedPortalUser(TENANT_A, 'buyer@example.com');

    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/portal/auth/login',
      payload: { email: 'Buyer@Example.com', password: 'correct-horse-battery' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.user).toMatchObject({ email: 'buyer@example.com' });
    expect(typeof ok.json().data.token).toBe('string');

    // The lastLoginAt write happened under the tenant the lookup returned.
    const stored = await ctx.owner.portalUser.findFirst({ where: { email: 'buyer@example.com' } });
    expect(stored?.lastLoginAt).toBeInstanceOf(Date);

    const wrong = await ctx.app.inject({
      method: 'POST',
      url: '/portal/auth/login',
      payload: { email: 'buyer@example.com', password: 'not-the-password' },
    });
    expect(wrong.statusCode).toBe(401);

    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/portal/auth/login',
      payload: { email: 'nobody@example.com', password: 'whatever' },
    });
    expect(unknown.statusCode).toBe(401);

    // A disabled user is invisible to the pin, so this cannot succeed.
    await seedPortalUser(TENANT_B, 'gone@example.com', { status: 'DISABLED', isActive: false });
    const disabled = await ctx.app.inject({
      method: 'POST',
      url: '/portal/auth/login',
      payload: { email: 'gone@example.com', password: 'correct-horse-battery' },
    });
    expect(disabled.statusCode).toBe(401);
  });

  it('refuses an email that two tenants both use instead of picking one', async () => {
    await seedPortalUser(TENANT_A, 'shared@example.com');
    await seedPortalUser(TENANT_B, 'shared@example.com');

    const response = await ctx.app.inject({
      method: 'POST',
      url: '/portal/auth/login',
      payload: { email: 'shared@example.com', password: 'correct-horse-battery' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('AMBIGUOUS_ACCOUNT');
  });

  it('accepts a single-use invite once, and only with the token that names it', async () => {
    const invited = await ctx.owner.portalUser.create({
      data: {
        tenantId: TENANT_A,
        accountId: 'acct-1',
        email: 'invitee@example.com',
        status: 'INVITED',
        isActive: true,
        inviteToken: 'a'.repeat(48),
        inviteExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    const accepted = await ctx.app.inject({
      method: 'POST',
      url: '/portal/invite/accept',
      payload: { password: 'invited-customer-password', inviteToken: invited.inviteToken },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().data).toMatchObject({ id: invited.id, status: 'ACTIVE' });
    // The token is cleared and never echoed back (it is not in the safe select).
    expect(accepted.json().data).not.toHaveProperty('inviteToken');
    const cleared = await ctx.owner.portalUser.findUnique({ where: { id: invited.id } });
    expect(cleared?.inviteToken).toBeNull();
    const login = await ctx.app.inject({ method: 'POST', url: '/portal/auth/login', payload: {
      email: invited.email, password: 'invited-customer-password',
    } });
    expect(login.statusCode).toBe(200);
    const headers = { authorization: 'Bearer ' + login.json().data.token };
    expect((await ctx.app.inject({ method: 'GET', url: '/portal/me', headers })).statusCode).toBe(200);
    await ctx.owner.portalUser.update({ where: { id: invited.id }, data: { status: 'DISABLED', isActive: false } });
    for (const resource of ['orders', 'invoices', 'tickets']) {
      expect((await ctx.app.inject({ method: 'GET', url: '/portal/' + resource, headers })).statusCode).toBe(401);
    }

    // Second click: the token is gone, and the pin admits nothing.
    const again = await ctx.app.inject({
      method: 'POST',
      url: '/portal/invite/accept',
      payload: { password: 'invited-customer-password', inviteToken: invited.inviteToken },
    });
    expect(again.statusCode).toBe(404);

    const bogus = await ctx.app.inject({
      method: 'POST',
      url: '/portal/invite/accept',
      payload: { password: 'invited-customer-password', inviteToken: 'b'.repeat(48) },
    });
    expect(bogus.statusCode).toBe(404);
  });

  // ── portal session routes ─────────────────────────────────────────────────
  it('binds the portal session tenant for the account surfaces', async () => {
    const userA = await seedPortalUser(TENANT_A, 'buyer@example.com');
    const session = signPortalSession({ sub: userA.id, tid: TENANT_A, acc: userA.accountId });
    const auth = { authorization: `Bearer ${session.token}` };

    await ctx.owner.portalShare.create({
      data: {
        tenantId: TENANT_A,
        portalUserId: userA.id,
        recordType: 'quote',
        recordId: 'quote-shared-1',
        createdBy: 'user-1',
      },
    });

    const me = await ctx.app.inject({ method: 'GET', url: '/portal/me', headers: auth });
    expect(me.statusCode).toBe(200);
    expect(me.json().data).toMatchObject({ id: userA.id, email: 'buyer@example.com' });

    const records = await ctx.app.inject({ method: 'GET', url: '/portal/me/records', headers: auth });
    expect(records.statusCode).toBe(200);
    expect(records.json().data.shared).toEqual([
      { recordType: 'quote', recordId: 'quote-shared-1', permission: 'VIEW' },
    ]);

    // No session at all: 401, not an empty portal.
    const anonymous = await ctx.app.inject({ method: 'GET', url: '/portal/me' });
    expect(anonymous.statusCode).toBe(401);
  });

  // ── authenticated routes still work (tenantScopeMiddleware) ───────────────
  it('persists branding and disables and restores only the linked portal login', async () => {
    const permissions = ['settings:read', 'settings:update'];
    const headers = { authorization: 'Bearer ' + jwtFor(ctx.app, TENANT_A, permissions) };
    const branding = '/api/v1/portal/branding';
    const fields = { primaryColor: '#123456', companyName: 'Alpha' };
    expect((await ctx.app.inject({ method: 'PATCH', url: branding, headers, payload: fields })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url: branding, headers })).json().data).toMatchObject(fields);
    const url = '/api/v1/portal/users';
    const payload = { accountId: 'a', contactId: 'c', email: 'buyer@example.com', password: 'portal-test-password' };
    const provision = () => ctx.app.inject({ method: 'POST', url, headers, payload });
    const login = () => ctx.app.inject({ method: 'POST', url: '/portal/auth/login', payload });
    const created = await provision();
    expect(created.statusCode).toBe(201);
    const id = created.json().data.id;
    const disable = (tenant: string) => ctx.app.inject({
      method: 'DELETE', url: url + '/' + id,
      headers: { authorization: 'Bearer ' + jwtFor(ctx.app, tenant, permissions) },
    });
    await disable(TENANT_B);
    expect((await login()).statusCode).toBe(200);
    await disable(TENANT_A);
    expect((await login()).statusCode).toBe(401);
    expect((await provision()).json().data.id).toBe(id);
    expect((await login()).statusCode).toBe(200);
  });

  it('keeps an authenticated request inside its own tenant', async () => {
    await seedToken(TENANT_A, { token: 'tok-tenant-a' });
    await seedToken(TENANT_B, { token: 'tok-tenant-b' });

    const asA = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/portal/tokens',
      headers: { authorization: `Bearer ${jwtFor(ctx.app, TENANT_A, ['settings:read'])}` },
    });
    expect(asA.statusCode).toBe(200);
    expect(asA.json().data.map((row: { tenantId: string }) => row.tenantId)).toEqual([TENANT_A]);

    const asB = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/portal/tokens',
      headers: { authorization: `Bearer ${jwtFor(ctx.app, TENANT_B, ['settings:read'])}` },
    });
    expect(asB.statusCode).toBe(200);
    expect(asB.json().data.map((row: { tenantId: string }) => row.tenantId)).toEqual([TENANT_B]);

    // No token, no rows: an unauthenticated caller cannot reach this at all.
    const anonymous = await ctx.app.inject({ method: 'GET', url: '/api/v1/portal/tokens' });
    expect(anonymous.statusCode).toBe(401);
  });

  // ── the pin contract, in the shared helper ──────────────────────────────
  it('satisfies the pin contract: the raw client reads the pinned row, the scoped client is refused', async () => {
    const tokenA = await seedToken(TENANT_A);
    await expectPinContract({
      label: 'portal_token_pin',
      pinClient: ctx.prisma,
      lookup: (client) => findPortalTokenByToken(client as never, tokenA.token),
      expectedId: tokenA.id,
    });
  });

  // ── NEGATIVE CONTROL ─────────────────────────────────────────────────────
  it('negative control: without the invite pin, a valid invite gets a 404', async () => {
    const pending = await ctx.owner.portalUser.create({
      data: {
        tenantId: TENANT_A,
        accountId: 'acct-1',
        email: 'nc-invitee@example.com',
        status: 'INVITED',
        isActive: true,
        inviteToken: 'c'.repeat(48),
        inviteExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    await ctx.owner.$executeRawUnsafe('DROP POLICY portal_invite_pin ON "PortalUser"');
    try {
      const broken = await ctx.app.inject({
        method: 'POST',
        url: '/portal/invite/accept',
        payload: { password: 'invited-customer-password', inviteToken: pending.inviteToken },
      });
      expect(broken.statusCode).toBe(404);
    } finally {
      await ctx.owner.$executeRawUnsafe(
        'CREATE POLICY portal_invite_pin ON "PortalUser" USING ("inviteToken" = nexus_portal_invite_token()) WITH CHECK (false)'
      );
    }

    const restored = await ctx.app.inject({
      method: 'POST',
      url: '/portal/invite/accept',
      payload: { password: 'invited-customer-password', inviteToken: pending.inviteToken },
    });
    expect(restored.statusCode).toBe(200);
  });

  it('negative control: without the login pin, a valid credential gets a 401', async () => {
    await seedPortalUser(TENANT_A, 'nc-buyer@example.com');

    await ctx.owner.$executeRawUnsafe('DROP POLICY portal_login_email_pin ON "PortalUser"');
    try {
      const broken = await ctx.app.inject({
        method: 'POST',
        url: '/portal/auth/login',
        payload: { email: 'nc-buyer@example.com', password: 'correct-horse-battery' },
      });
      expect(broken.statusCode).toBe(401);
    } finally {
      await ctx.owner.$executeRawUnsafe(
        `CREATE POLICY portal_login_email_pin ON "PortalUser" USING ("isActive" AND "status" = 'ACTIVE' AND lower("email") = nexus_portal_login_email()) WITH CHECK (false)`
      );
    }

    const restored = await ctx.app.inject({
      method: 'POST',
      url: '/portal/auth/login',
      payload: { email: 'nc-buyer@example.com', password: 'correct-horse-battery' },
    });
    expect(restored.statusCode).toBe(200);
  });

  it('negative control: without the pin, the valid token gets a 404', async () => {
    const tokenA = await seedToken(TENANT_A);

    const works = await ctx.app.inject({ method: 'GET', url: `/portal/${tokenA.token}` });
    expect(works.statusCode).toBe(200);

    await ctx.owner.$executeRawUnsafe('DROP POLICY portal_token_pin ON "PortalToken"');
    try {
      const broken = await ctx.app.inject({ method: 'GET', url: `/portal/${tokenA.token}` });
      expect(broken.statusCode).toBe(404);
      // And at SQL level: the token names a row the app role can no longer see.
      expect(
        await rowsVisibleWithSetting(
          ctx.prisma,
          PORTAL_TOKEN_SETTING,
          tokenA.token,
          'SELECT count(*) FROM "PortalToken"'
        )
      ).toBe(0);
    } finally {
      // Put it back exactly as the migration creates it.
      await ctx.owner.$executeRawUnsafe(
        'CREATE POLICY portal_token_pin ON "PortalToken" USING ("token" = nexus_portal_token()) WITH CHECK (false)'
      );
    }

    const restored = await ctx.app.inject({ method: 'GET', url: `/portal/${tokenA.token}` });
    expect(restored.statusCode).toBe(200);
  });
});
