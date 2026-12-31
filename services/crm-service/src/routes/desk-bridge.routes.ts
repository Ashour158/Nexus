import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS as P,
  resolveRecordScope,
  checkPermission,
  verifyInternalServiceToken,
  runInTenantScope,
  checkCommercialAccess,
  requirePermission,
} from '@nexus/service-utils';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';
import { maskFieldPermissions } from '../lib/write-guards.js';
import { filterReadableRecords, canReadAccountDetail } from '../lib/sharing.js';
import { resolveSubordinateIds } from '../lib/access-context.js';
import { ensureLinked, BridgeError, connection, dispatch, receive, summaryExpiry } from '../lib/desk-bridge.js';

export async function registerDeskBridge(app: FastifyInstance, db: CrmPrisma) {
  // Include early authorization failures and binary responses. A cached denial
  // must not survive a seat change, nor can another actor reuse a prior result.
  app.addHook('onSend', async (req, reply, payload) => {
    const path = req.routeOptions.url ?? '';
    if (path.startsWith('/api/v1/accounts/:id/desk') || path.startsWith('/internal/accounts/:id/desk') ||
        path === '/api/v1/desk-bridge/command') {
      reply.header('Cache-Control', 'private, no-store');
    }
    return payload;
  });
  const read = [requirePermission(P.ACCOUNTS.READ), requirePermission(P.TICKETS.READ)];
  const review = [...read, requirePermission(P.DEALS.UPDATE)];
  async function scope(req: FastifyRequest, mode: 'read' | 'select' | 'disconnect' = 'read') {
    const jwt = req.user as JwtPayload;
    const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.params);
    const account = await db.account.findFirst({
      where: { id, tenantId: jwt.tenantId, deletedAt: null },
      select: { id: true, ownerId: true },
    });
    const reports =
      account &&
      account.ownerId !== jwt.sub &&
      resolveRecordScope(jwt.permissions ?? [], P.ACCOUNTS.READ) === 'team'
        ? await resolveSubordinateIds(jwt, req.headers.authorization)
        : undefined;
    if (!account || !(await canReadAccountDetail(db, jwt, account, reports))) throw new BridgeError(403);
    const grant = connection(jwt.tenantId, id);
    if (grant && !grant.link.crmActors.includes(jwt.sub)) throw new BridgeError(403);
    if (grant) await ensureLinked(db, grant);
    const { contactId } = z
      .object({ contactId: z.string().min(1).max(128).optional() })
      .parse(req.method === 'POST' ? req.body : req.query);
    const contacts: { id: string; name: string }[] = [];
    if (grant?.link.requesters && mode !== 'disconnect') {
      if (!checkPermission(jwt.permissions ?? [], P.CONTACTS.READ)) throw new BridgeError(403);
      const rows = await db.contact.findMany({
        where: {
          tenantId: jwt.tenantId,
          accountId: id,
          isActive: true,
          deletedAt: null,
          id: { in: grant.link.requesters.map((r) => r.contactId) },
        },
        select: { id: true, ownerId: true, firstName: true, lastName: true },
        orderBy: [{ lastName: 'asc' }, { id: 'asc' }],
      });
      const readable = await filterReadableRecords(
        db,
        jwt.tenantId,
        jwt,
        'contact',
        rows,
        resolveRecordScope(jwt.permissions ?? [], P.CONTACTS.READ) === 'team' &&
          rows.some((row) => row.ownerId !== jwt.sub)
          ? (reports ?? (await resolveSubordinateIds(jwt, req.headers.authorization)))
          : undefined,
      );
      const masked = await maskFieldPermissions(db, jwt.tenantId, 'contact', readable, jwt.roles);
      if (Array.isArray(masked))
        for (const c of masked) {
          const name = [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
          if (name && c.id) contacts.push({ id: c.id, name });
        }
      if (!contacts.length || ((mode !== 'select' || contactId) && !contacts.some((c) => c.id === contactId)))
        throw new BridgeError(403);
    } else if (contactId) throw new BridgeError(403);
    return { tenantId: jwt.tenantId, actor: jwt.sub, id, grant, contacts, contactId };
  }
  // Finance authenticates independently of the original CRM requester.
  // Return only the service-case projection. No account history or files.
  // A peer call can outlive a record share. Repeat both local visibility checks before
  // returning any customer data, including cached-looking summary and binary responses.
  async function withCurrentAccess(req: FastifyRequest, operation: Parameters<typeof dispatch>[4], payload: unknown) {
    const before = await scope(req);
    const data = await dispatch(db, before.tenantId, before.actor, before.id, operation, payload);
    const after = await scope(req);
    if (!after.grant || after.grant.pair.secret !== before.grant?.pair.secret ||
        after.grant.pair.epoch !== before.grant?.pair.epoch) throw new BridgeError(403);
    return { success: true, data };
  }

  app.get('/internal/accounts/:id/desk/billing-check', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const key = process.env.DESK_BILLING_SECRET;
    const tenantId = req.headers['x-tenant-id'];
    const stamp = req.headers['x-desk-timestamp'];
    const signature = req.headers['x-desk-signature'];
    if (!verifyInternalServiceToken(req.headers['x-service-token']) ||
        !key || key.trim().length < 32 || typeof tenantId !== 'string' || !tenantId ||
        typeof stamp !== 'string' || !/^\d{13}$/.test(stamp) || Math.abs(Date.now() - Number(stamp)) > 30000 ||
        typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) throw new BridgeError(403);
    const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
    const { id } = z.object({ id: identifier }).parse(req.params);
    const { caseId, contactId, requesterId } = z.object({
      caseId: identifier, contactId: identifier.optional(), requesterId: identifier,
    }).strict().parse(req.query);
    const binding = JSON.stringify([stamp, tenantId, id, caseId, contactId ?? '', requesterId]);
    const expected = createHmac('sha256', key).update(binding).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new BridgeError(403);
    return runInTenantScope({ tenantId }, async () => {
      await checkCommercialAccess(tenantId, 'crm-service', '/api/v1/desk-bridge/command');
      const account = await db.account.findFirst({
        where: { id, tenantId, deletedAt: null }, select: { id: true },
      });
      if (!account) throw new BridgeError(403);
      const data = await dispatch(db, tenantId, requesterId, id, 'service-case', { caseId, contactId });
      return { success: true, data };
    });
  });
  app.post('/api/v1/desk-bridge/command', { bodyLimit: 16384 }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try {
      if (req.headers.authorization || req.user) throw new BridgeError(403);
      return await receive(db, req.body, req.headers['x-nexus-signature'], req.headers['x-tenant-id']);
    } catch (e) {
      return reply
        .code(e instanceof BridgeError ? e.statusCode : e instanceof z.ZodError ? 400 : 503)
        .send({ error: 'Desk command refused', requestId: req.id });
    }
  });
  // A seller can submit on behalf of a confirmed contact without reading support history.
  const seller = [requirePermission(P.ACCOUNTS.READ), requirePermission(P.CONTACTS.READ)];
  async function sellerScope(req: FastifyRequest) {
    const user = req.user as JwtPayload;
    const tenants = (process.env.DESK_SELLER_INTAKE_TENANTS ?? '').split(',').map(t => t.trim());
    if (!user.tenantId || !tenants.includes(user.tenantId) || !user.roles.includes('SALES_REP'))
      throw new BridgeError(403);
    const current = await scope(req, 'select');
    if (!current.grant?.link.scopes.includes('create') || !current.contacts.length)
      throw new BridgeError(403);
    return { ...current, grant: current.grant };
  }
  app.get('/api/v1/accounts/:id/desk/intake', { preHandler: seller }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { tenantId, grant, id, actor, contacts, contactId } = await sellerScope(req);
    const pending = contactId ? await db.deskReceipt.findMany({
      where: {
        tenantId, pairId: grant.pair.pairId, epoch: grant.pair.epoch, accountId: id,
        actorId: actor, contactId, kind: 'CREATE', status: 'PENDING',
      },
      orderBy: { createdAt: 'asc' }, take: 20, select: { intentId: true, createdAt: true },
    }) : [];
    return { success: true, data: { connected: true, create: true, contacts, pending, expiresAt: grant.pair.expiresAt } };
  });
  async function sellerReceipt(req: FastifyRequest, operation: 'create' | 'receipt') {
    const before = await sellerScope(req);
    if (!before.contactId) throw new BridgeError(403);
    const result = await withCurrentAccess(req, operation, req.body);
    const receipt = z.object({ case: z.object({ number: z.union([z.string(), z.number()]) }) }).parse(result.data);
    return { success: true, data: receipt };
  }
  app.post('/api/v1/accounts/:id/desk/intake', { preHandler: seller }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return sellerReceipt(req, 'create');
  });
  app.post('/api/v1/accounts/:id/desk/intake/recover', { preHandler: seller }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return sellerReceipt(req, 'receipt');
  });

  app.get('/api/v1/accounts/:id/desk', { preHandler: read }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { tenantId, actor, id, grant, contacts, contactId } = await scope(req, 'select');
    if (!grant) return { success: true, data: { connected: false } };
    if (contacts.length && !contactId)
      return { success: true, data: { connected: true, contacts, expiresAt: grant.pair.expiresAt } };
    const result = await dispatch(db, tenantId, actor, id, 'summary', req.query);
    const pending = await db.deskReceipt.findMany({
      where: {
        tenantId,
        pairId: grant.pair.pairId,
        epoch: grant.pair.epoch,
        accountId: id,
        actorId: actor,
        contactId: contactId ?? null,
        kind: 'CREATE',
        status: 'PENDING',
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: { intentId: true, createdAt: true },
    });
    const stats =
      grant.link.scopes.includes('referral') &&
      checkPermission((req.user as JwtPayload).permissions ?? [], P.DEALS.UPDATE)
        ? await db.deskReceipt.groupBy({
            by: ['status'],
            where: {
              tenantId,
              accountId: id,
              pairId: grant.pair.pairId,
              epoch: grant.pair.epoch,
              contactId: contactId ?? null,
              kind: 'REFERRAL',
            },
            _count: { _all: true },
            _min: { createdAt: true },
          })
        : undefined;
    const current = await scope(req, 'select');
    if (!current.grant || current.grant.pair.secret !== grant.pair.secret ||
        current.grant.pair.epoch !== grant.pair.epoch) throw new BridgeError(403);
    return {
      success: true,
      data: {
        ...result,
        review: stats && {
          pending: stats.find((s) => s.status === 'PENDING')?._count._all ?? 0,
          oldest: stats.find((s) => s.status === 'PENDING')?._min.createdAt,
          accepted: stats.find((s) => s.status === 'ACCEPTED')?._count._all ?? 0,
          declined: stats.find((s) => s.status === 'DECLINED')?._count._all ?? 0,
        },
        connected: true,
        contacts: current.contacts,
        pending,
        serviceCase:
          grant.link.scopes.includes('service-case') &&
          checkPermission((req.user as JwtPayload).permissions ?? [], P.QUOTES.READ),
        conversation: grant.link.scopes.includes('conversation'),
        reply: grant.link.scopes.includes('reply') && checkPermission((req.user as JwtPayload).permissions ?? [], P.TICKETS.UPDATE),
        expiresAt: summaryExpiry(current.grant.pair.expiresAt, result),
        create: grant.link.scopes.includes('create') && checkPermission((req.user as JwtPayload).permissions ?? [], P.TICKETS.CREATE),
        referrals: !!stats,
        asOf: new Date().toISOString(),
      },
    };
  });
  app.post(
    '/api/v1/accounts/:id/desk',
    { preHandler: [...read, requirePermission(P.TICKETS.CREATE)] },
    async (req) => {
      return withCurrentAccess(req, 'create', req.body);
    },
  );
  app.post(
    '/api/v1/accounts/:id/desk/recover',
    { preHandler: [...read, requirePermission(P.TICKETS.CREATE)] },
    async (req) => {
      return withCurrentAccess(req, 'receipt', req.body);
    },
  );
  app.get(
    '/api/v1/accounts/:id/desk/service-case',
    { preHandler: [...read, requirePermission(P.QUOTES.READ)] },
    async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withCurrentAccess(req, 'service-case', req.query);
    },
  );
  app.get('/api/v1/accounts/:id/desk/conversation', { preHandler: read }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return withCurrentAccess(req, 'conversation', req.query);
  });
  app.get('/api/v1/accounts/:id/desk/attachment', { preHandler: read }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return withCurrentAccess(req, 'attachment', req.query);
  });
  app.post(
    '/api/v1/accounts/:id/desk/reply',
    { preHandler: [...read, requirePermission(P.TICKETS.UPDATE)] },
    async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withCurrentAccess(req, 'reply', req.body);
    },
  );
  app.post(
    '/api/v1/accounts/:id/desk/disconnect',
    { preHandler: [...read, requirePermission(P.INTEGRATIONS.MANAGE)] },
    async (req) => {
      const { tenantId, actor, id, grant } = await scope(req, 'disconnect');
      const { confirmAccountId } = z
        .object({ confirmAccountId: z.literal(id) })
        .strict()
        .parse(req.body);
      if (!grant) throw new BridgeError(403);
      await db.deskReceipt.create({
        data: {
          tenantId,
          actorId: actor,
          accountId: id,
          pairId: grant.pair.pairId,
          epoch: grant.pair.epoch,
          kind: 'UNLINK',
          intentId: confirmAccountId,
          status: 'REVOKED',
          digest: 'revoked',
        },
      });
      return { success: true, data: { connected: false } };
    },
  );
  async function referrals(req: FastifyRequest) {
    const { tenantId, actor, id, grant, contactId, contacts } = await scope(req);
    if (!grant?.link.scopes.includes('referral')) throw new BridgeError(403);
    return {
      actor,
      buyer: contacts.find(c => c.id === contactId)?.name,
      where: {
        tenantId,
        accountId: id,
        pairId: grant.pair.pairId,
        epoch: grant.pair.epoch,
        contactId: contactId ?? null,
        kind: 'REFERRAL',
        status: 'PENDING',
      },
    };
  }
  // Recheck the latest customer message at display and again at acceptance.
  // No customer body is copied to CRM. Edited, withdrawn or replaced messages
  // have a different intent and cannot authorize an old pending referral.
  async function currentEvidence(req: FastifyRequest, row: { intentId: string; remoteId: string | null; contactId: string | null }) {
    if (!row.remoteId || row.intentId[14] !== '8') return null;
    const { data } = await withCurrentAccess(req, 'renewal-evidence', {
      caseId: row.remoteId, ...(row.contactId ? { contactId: row.contactId } : {}),
    });
    if (!('excerpt' in data) || data.intentId !== row.intentId) return null;
    return { caseNumber: data.caseNumber, requestedAt: data.requestedAt, excerpt: data.excerpt, buyer: data.buyer };
  }
  app.get('/api/v1/accounts/:id/desk/referrals', { preHandler: review }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { where, buyer } = await referrals(req);
    const rows = await db.deskReceipt.findMany({
      where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50,
      select: { id: true, intentId: true, remoteId: true, contactId: true, createdAt: true },
    });
    const data = [];
    for (let start = 0; start < rows.length; start += 4) {
      data.push(...await Promise.all(rows.slice(start, start + 4).map(async row => {
        const proof = await currentEvidence(req, row).catch(error => {
          if (error instanceof BridgeError && [404, 409].includes(error.statusCode)) return null;
          throw error;
        });
        return { id: row.id, createdAt: row.createdAt,
          evidence: proof ? { ...proof, buyer: buyer ?? proof.buyer } : null };
      })));
    }
    const history = await db.deskReceipt.findMany({
      where: { ...where, status: { in: ['ACCEPTED', 'DECLINED'] } },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 20,
      select: { id: true, createdAt: true, updatedAt: true, status: true, dealId: true },
    });
    await referrals(req);
    return { success: true, data: [...data, ...history] };
  });
  app.patch('/api/v1/accounts/:id/desk/referrals/:receipt', { preHandler: review }, async (req) => {
    const { actor, where } = await referrals(req);
    const { receipt } = z.object({ receipt: z.string().min(1) }).parse(req.params);
    const decision = z
      .discriminatedUnion('status', [
        z.object({ status: z.literal('DECLINED') }).strict(),
        z.object({ status: z.literal('ACCEPTED'), dealId: z.string().min(1) }).strict(),
      ])
      .parse(req.body);
    if (
      decision.status === 'ACCEPTED' &&
      !(await db.deal.findFirst({
        where: {
          tenantId: where.tenantId,
          id: decision.dealId,
          accountId: where.accountId,
          ownerId: actor,
          status: 'OPEN',
          deletedAt: null,
        },
        select: { id: true },
      }))
    )
      throw new BridgeError(403);
    if (decision.status === 'ACCEPTED') {
      const row = await db.deskReceipt.findFirst({ where: { ...where, id: receipt },
        select: { intentId: true, remoteId: true, contactId: true } });
      if (!row || !(await currentEvidence(req, row))) throw new BridgeError(409);
    }
    // The external evidence check may outlive a deal transfer, closure or
    // account change. Keep the final ownership check and decision together.
    const result = await db.$transaction(async tx => {
      if (decision.status === 'ACCEPTED') {
        const [owned] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Deal" WHERE "tenantId" = ${where.tenantId} AND id = ${decision.dealId}
            AND "accountId" = ${where.accountId} AND "ownerId" = ${actor}
            AND status = 'OPEN' AND "deletedAt" IS NULL FOR SHARE
        `;
        if (!owned) throw new BridgeError(403);
      }
      return tx.deskReceipt.updateMany({
        where: { ...where, id: receipt },
        data: { ...decision, reviewer: actor, reason: null },
      });
    });
    if (!result.count) throw new BridgeError(409);
    return { success: true, data: { status: decision.status } };
  });
}
