import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS as P, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';
import { canReadAccountDetail } from '../lib/sharing.js';
import { resolveSubordinateIds } from '../lib/access-context.js';
import { BridgeError, connection, dispatch, receive } from '../lib/desk-bridge.js';

export async function registerDeskBridge(app: FastifyInstance, db: CrmPrisma) {
  const read = [requirePermission(P.ACCOUNTS.READ), requirePermission(P.TICKETS.READ)];
  const review = [...read, requirePermission(P.DEALS.UPDATE)];
  async function scope(req: FastifyRequest) {
    const jwt = req.user as JwtPayload;
    const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.params);
    const account = await db.account.findFirst({
      where: { id, tenantId: jwt.tenantId, deletedAt: null },
      select: { id: true, ownerId: true },
    });
    if (
      !account ||
      !(await canReadAccountDetail(
        db,
        jwt,
        account,
        account.ownerId === jwt.sub ? undefined : await resolveSubordinateIds(jwt, req.headers.authorization),
      ))
    )
      throw new BridgeError(403);
    const grant = connection(jwt.tenantId, id);
    if (grant && !grant.link.crmActors.includes(jwt.sub)) throw new BridgeError(403);
    return { tenantId: jwt.tenantId, actor: jwt.sub, id, grant };
  }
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
  app.get('/api/v1/accounts/:id/desk', { preHandler: read }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { tenantId, actor, id, grant } = await scope(req);
    if (!grant) return { success: true, data: { connected: false } };
    const result = await dispatch(db, tenantId, actor, id, 'summary', req.query);
    return {
      success: true,
      data: {
        ...result,
        connected: true,
        create: grant.link.scopes.includes('create'),
        referrals: grant.link.scopes.includes('referral'),
        asOf: new Date().toISOString(),
      },
    };
  });
  app.post('/api/v1/accounts/:id/desk', { preHandler: [...read, requirePermission(P.TICKETS.CREATE)] }, async (req) => {
    const { tenantId, actor, id } = await scope(req);
    return { success: true, data: await dispatch(db, tenantId, actor, id, 'create', req.body) };
  });
  async function referrals(req: FastifyRequest) {
    const { tenantId, actor, id, grant } = await scope(req);
    if (!grant?.link.scopes.includes('referral')) throw new BridgeError(403);
    return {
      actor,
      where: {
        tenantId,
        accountId: id,
        pairId: grant.pair.pairId,
        epoch: grant.pair.epoch,
        kind: 'REFERRAL',
        status: 'PENDING',
      },
    };
  }
  app.get('/api/v1/accounts/:id/desk/referrals', { preHandler: review }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { where } = await referrals(req);
    return {
      success: true,
      data: await db.deskReceipt.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        take: 50,
        select: { id: true, reason: true, createdAt: true },
      }),
    };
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
          deletedAt: null,
        },
        select: { id: true },
      }))
    )
      throw new BridgeError(403);
    const result = await db.deskReceipt.updateMany({
      where: { ...where, id: receipt },
      data: { ...decision, reviewer: actor },
    });
    if (!result.count) throw new BridgeError(409);
    return { success: true, data: { status: decision.status } };
  });
}
