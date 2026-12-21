import { randomBytes } from 'node:crypto';
import { runInTenantScope } from '@nexus/service-utils';
import type { PortalPrisma } from '../prisma.js';
import { hashPassword, signPortalSession, verifyPassword, type PortalSession } from '../lib/portal-auth.js';
import {
  findPortalInviteeByInviteToken,
  findPortalLoginCandidates,
} from '../lib/pinned-lookup.js';

/** Columns safe to return for a portal user (never the passwordHash). */
const PORTAL_USER_SAFE_SELECT = {
  id: true,
  tenantId: true,
  accountId: true,
  contactId: true,
  email: true,
  name: true,
  portalRole: true,
  status: true,
  isActive: true,
  inviteExpiresAt: true,
  invitedBy: true,
  acceptedAt: true,
  lastLoginAt: true,
  createdAt: true,
} as const;

const INVITE_TTL_DAYS = 14;

/**
 * Logged-in portal-user surface (B9). A PortalUser authenticates with
 * email+password, receives a signed portal session, and can then read ONLY
 * their own account's quotes / orders / invoices / tickets and accept a quote.
 *
 * Cross-service reads are proxied to finance-service / ticket-service via their
 * INTERNAL (`/api/v1/internal/...`) endpoints using `x-service-token` +
 * `x-tenant-id`. Every read is scoped by BOTH tenantId and accountId (taken from
 * the verified session, never from the client) so a portal user can never see
 * another account's data. Record outages must not masquerade as empty accounts.
 */
function financeBase(): string {
  return process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
}
function ticketBase(): string {
  return process.env.TICKET_SERVICE_URL ?? 'http://localhost:3029';
}
function serviceHeaders(tenantId: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
    'x-tenant-id': tenantId,
  };
}

async function proxyList(url: string, tenantId: string): Promise<unknown[]> {
  const res = await fetch(url, { headers: serviceHeaders(tenantId), signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('Portal records are temporarily unavailable.');
  const body = await res.json() as { data?: unknown };
  if (Array.isArray(body.data)) return body.data;
  const nested = (body.data as { data?: unknown } | null)?.data;
  if (Array.isArray(nested)) return nested;
  throw new Error('Portal records did not include a list.');
}

export function createPortalAccountService(prisma: PortalPrisma, pinPrisma: PortalPrisma) {
  const users = (prisma as unknown as { portalUser: any }).portalUser;
  const shares = (prisma as unknown as { portalShare: any }).portalShare;

  /**
   * Preserve the account default until the first applicable grant. Keep
   * revoked grants in this query so removing the last grant cannot expand
   * access back to the entire account.
   */
  async function narrowBySharesIfAny(
    session: PortalSession,
    recordType: 'quote' | 'invoice' | 'document',
    rows: unknown[]
  ): Promise<unknown[]> {
    const grants: Array<{ recordId: string; revokedAt: Date | null }> = await shares.findMany({
      where: {
        tenantId: session.tid,
        recordType,
        OR: [{ portalUserId: session.sub }, { portalUserId: null, accountId: session.acc }],
      },
      select: { recordId: true, revokedAt: true },
    });
    if (!['customer', 'partner'].includes((await service.me(session))?.portalRole)) return [];
    if (grants.length === 0) return rows;
    const allowed = new Set(grants.filter(g => !g.revokedAt).map((g) => g.recordId));
    return rows.filter((r) => {
      const id = (r as { id?: string }).id;
      return typeof id === 'string' && allowed.has(id);
    });
  }

  const service = {
    // ── Admin provisioning (called from JWT-protected /api/v1/portal/users) ──
    async createUser(
      tenantId: string,
      input: { accountId: string; email: string; name?: string | null; password: string; portalRole?: string; contactId?: string | null }
    ) {
      const email = input.email.toLowerCase().trim();
      // Re-enable only the exact disabled identity. Never transfer another
      // account's portal login (or its record grants) on an email match.
      if (input.contactId) {
        const identity = { tenantId, accountId: input.accountId, contactId: input.contactId, email };
        const disabled = await users.findFirst({
          where: { ...identity, status: 'DISABLED' }, select: { id: true },
        });
        if (disabled) {
          return users.update({
            where: { ...identity, id: disabled.id, status: 'DISABLED' },
            data: { portalRole: input.portalRole, status: 'ACTIVE', isActive: true, acceptedAt: new Date(), passwordHash: hashPassword(input.password),
              inviteToken: null, inviteExpiresAt: null },
            select: PORTAL_USER_SAFE_SELECT,
          });
        }
      }
      const user = await users.create({
        data: {
          tenantId,
          accountId: input.accountId,
          contactId: input.contactId ?? null,
          email,
          name: input.name ?? null,
          portalRole: input.portalRole ?? 'customer',
          status: 'ACTIVE',
          passwordHash: hashPassword(input.password),
        },
        select: PORTAL_USER_SAFE_SELECT,
      });
      return user;
    },

    /**
     * Invite an external portal user. Creates the PortalUser as status=INVITED
     * with a single-use invite token and NO password (passwordHash stays null,
     * so login is impossible until the customer accepts and sets a password).
     * Returns the safe row plus the raw inviteToken so the caller can hand it to
     * the invited party (email delivery is out of scope — documented hook).
     */
    async inviteUser(
      tenantId: string,
      invitedBy: string,
      input: { accountId: string; email: string; name?: string | null; portalRole?: string; contactId?: string | null }
    ) {
      const inviteToken = randomBytes(24).toString('hex');
      const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
      const identity = { tenantId, accountId: input.accountId, contactId: input.contactId ?? null, email: input.email.toLowerCase().trim() };
      const reusable = await users.findFirst({ where: { ...identity, status: { in: ['DISABLED', 'INVITED'] } }, select: { id: true } });
      if (reusable) {
        const user = await users.update({
          where: { id: reusable.id, ...identity, status: { in: ['DISABLED', 'INVITED'] } },
          data: { portalRole: input.portalRole, status: 'INVITED', isActive: true, passwordHash: null, acceptedAt: null, inviteToken, inviteExpiresAt, invitedBy },
          select: PORTAL_USER_SAFE_SELECT,
        });
        return { ...user, inviteToken };
      }
      const user = await users.create({
        data: {
          ...identity,
          name: input.name ?? null,
          portalRole: input.portalRole ?? 'customer',
          status: 'INVITED',
          isActive: true,
          passwordHash: null,
          inviteToken,
          inviteExpiresAt,
          invitedBy,
        },
        select: PORTAL_USER_SAFE_SELECT,
      });
      // Return the raw token once for secure delivery to the customer.
      return { ...user, inviteToken };
    },

    // Consume the invitation and activate the customer's own credential atomically.
    async acceptInvite(inviteToken: string, password: string) {
      // The invitee is not authenticated and the token is the whole credential, so
      // the row is read through the invite pin (one transaction, read-only), then
      // the status change runs under the tenant that row names. It deliberately
      // does NOT run inside the pinned transaction: the update sets inviteToken to
      // NULL, and a pin that admitted that write would have to admit every row
      // whose inviteToken is already NULL -- i.e. every active portal user.
      const user = await findPortalInviteeByInviteToken(pinPrisma, inviteToken);
      if (!user) return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Invite not found' };
      if (user.status === 'DISABLED') return { ok: false as const, code: 'DISABLED' as const, message: 'Invite is no longer valid' };
      if (user.inviteExpiresAt && user.inviteExpiresAt < new Date()) {
        return { ok: false as const, code: 'EXPIRED' as const, message: 'Invite has expired' };
      }
      return runInTenantScope({ tenantId: user.tenantId, userId: user.id }, async () => {
        // Conditional on the token still matching: two clicks on the same invite
        // link must not both succeed, and the second must not resurrect a token
        // somebody else already cleared.
        const updated = await users.updateMany({
          where: { id: user.id, tenantId: user.tenantId, inviteToken, status: 'INVITED', isActive: true, inviteExpiresAt: { gt: new Date() } },
          data: { status: 'ACTIVE', passwordHash: hashPassword(password), acceptedAt: new Date(), inviteToken: null, inviteExpiresAt: null },
        });
        if (updated.count === 0) {
          return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Invite not found' };
        }
        const accepted = await users.findFirst({
          where: { id: user.id, tenantId: user.tenantId },
          select: PORTAL_USER_SAFE_SELECT,
        });
        return { ok: true as const, data: accepted };
      });
    },

    async listUsers(tenantId: string, accountId?: string) {
      const rows = await users.findMany({
        where: { tenantId, ...(accountId ? { accountId } : {}) },
        orderBy: { createdAt: 'desc' },
        select: PORTAL_USER_SAFE_SELECT,
      });
      return rows;
    },

    /** Disable a portal user: status=DISABLED and isActive=false (blocks login). */
    async disableUser(tenantId: string, id: string) {
      return users.updateMany({ where: { tenantId, id }, data: { status: 'DISABLED', isActive: false, inviteToken: null, inviteExpiresAt: null } });
    },

    // ── Portal-user auth ────────────────────────────────────────────────────
    /**
     * Portal-user login.
     *
     * Login is the one public route that has to read tenant rows before a tenant
     * is known: it authenticates an email + password, and the request carries no
     * tenant at all. The lookup runs through a narrow, read-only pin keyed on the
     * normalised email (see prisma/migrations/20261210140000_public_surface_policies),
     * and the transaction that carries that setting does exactly one thing: this
     * query. The lastLoginAt write happens afterwards, in the tenant scope of the
     * row that was authenticated.
     *
     * An email is unique per tenant, not globally, so two tenants can legitimately
     * hold the same address. `findFirst` across tenants would log the person into
     * whichever portal the planner returned first -- a correctness bug with a
     * security shape -- so an ambiguous address is refused explicitly and the
     * caller maps it to its own error.
     */
    async login(
      email: string,
      password: string
    ): Promise<
      | { ok: true; data: { token: string; expiresAt: Date; user: { id: string; email: string; name: string | null; accountId: string } } }
      | { ok: false; code: 'INVALID_CREDENTIALS' | 'AMBIGUOUS_ACCOUNT' }
    > {
      const normalisedEmail = email.toLowerCase().trim();
      const candidates = await findPortalLoginCandidates(pinPrisma, normalisedEmail);
      if (candidates.length === 0) return { ok: false as const, code: 'INVALID_CREDENTIALS' as const };
      if (candidates.length > 1) return { ok: false as const, code: 'AMBIGUOUS_ACCOUNT' as const };

      const user = candidates[0]!;
      // No passwordHash → invited-but-not-credentialed user (documented hook): cannot log in.
      if (!user.passwordHash || !verifyPassword(password, user.passwordHash)) {
        return { ok: false as const, code: 'INVALID_CREDENTIALS' as const };
      }
      await runInTenantScope({ tenantId: user.tenantId, userId: user.id }, () =>
        users.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } })
      );
      const { token, expiresAt } = signPortalSession({ sub: user.id, tid: user.tenantId, acc: user.accountId, activation: user.acceptedAt?.getTime() });
      return {
        ok: true as const,
        data: {
          token,
          expiresAt,
          user: { id: user.id, email: user.email, name: user.name, accountId: user.accountId },
        },
      };
    },

    async me(session: PortalSession) {
      if (session.exp <= Math.floor(Date.now() / 1000)) return null;
      const user = await users.findFirst({
        where: { id: session.sub, tenantId: session.tid, accountId: session.acc, status: 'ACTIVE', isActive: true, acceptedAt: session.activation ? new Date(session.activation) : null },
        select: { id: true, email: true, name: true, accountId: true, contactId: true, portalRole: true, status: true, tenantId: true },
      });
      return user;
    },

    // ── Account-scoped read surfaces (proxied) ────────────────────
    async listQuotes(session: PortalSession) {
      if (!['customer', 'partner'].includes((await service.me(session))?.portalRole)) return [];
      const rows = await proxyList(`${financeBase()}/api/v1/internal/accounts/${session.acc}/quotes`, session.tid);
      return narrowBySharesIfAny(session, 'quote', rows);
    },
    async listOrders(session: PortalSession) {
      if (!['customer', 'partner'].includes((await service.me(session))?.portalRole)) return [];
      return proxyList(`${financeBase()}/api/v1/internal/accounts/${session.acc}/orders`, session.tid);
    },
    async listInvoices(session: PortalSession) {
      if (!['customer', 'partner'].includes((await service.me(session))?.portalRole)) return [];
      const rows = await proxyList(`${financeBase()}/api/v1/internal/accounts/${session.acc}/invoices`, session.tid);
      return narrowBySharesIfAny(session, 'invoice', rows);
    },
    async listTickets(session: PortalSession) {
      if (!await service.me(session)) return [];
      const rows = await proxyList(`${ticketBase()}/api/v1/internal/accounts/${session.acc}/tickets`, session.tid);
      return await service.me(session) ? rows : [];
    },

    /**
     * Accept a quote on behalf of the portal user. Verifies the quote belongs to
     * the session's account (via the finance internal read) BEFORE forwarding the
     * accept — a portal user can only accept their own account's quotes. Delegates
     * the actual status flip + convert-to-order to finance's internal accept
     * endpoint. Returns a discriminated result the route maps to 200/403/502.
     */
    async acceptQuote(
      session: PortalSession,
      quoteId: string
    ): Promise<{ ok: true; data: unknown } | { ok: false; code: 'FORBIDDEN' | 'UPSTREAM'; message: string }> {
      const buyer = await service.me(session);
      if (!buyer?.contactId || !buyer.email || !['customer', 'partner'].includes(buyer.portalRole)
        || !(await narrowBySharesIfAny(session, 'quote', [{ id: quoteId }])).length) {
        return { ok: false, code: 'FORBIDDEN', message: 'Quote not found for this account' };
      }
      // 1) ownership check
      let quote: { accountId?: string; contactId?: string; version?: number } | null = null;
      try {
        const res = await fetch(`${financeBase()}/api/v1/internal/quotes/${quoteId}`, {
          headers: serviceHeaders(session.tid),
        });
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as { data?: { accountId?: string } } | null;
          quote = body?.data ?? null;
        }
      } catch {
        quote = null;
      }
      if (!quote || quote.accountId !== session.acc || quote.contactId !== buyer.contactId ||
          !Number.isSafeInteger(quote.version)) {
        return { ok: false, code: 'FORBIDDEN', message: 'Quote not found for this account' };
      }
      // 2) forward accept (finance performs e-sign accept + convert-to-order)
      try {
        const res = await fetch(`${financeBase()}/api/v1/internal/quotes/${quoteId}/accept`, {
          method: 'POST',
          headers: serviceHeaders(session.tid),
          body: JSON.stringify({ acceptedBy: `portal-user:${session.sub}`, accountId: session.acc,
            contactId: buyer.contactId, email: buyer.email, version: quote.version }),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          return { ok: false, code: 'UPSTREAM', message: `finance accept failed: HTTP ${res.status} ${text}` };
        }
        const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
        return { ok: true, data: body?.data ?? null };
      } catch (err) {
        return { ok: false, code: 'UPSTREAM', message: `finance accept errored: ${(err as Error)?.message}` };
      }
    },
  };

  return service;
}
