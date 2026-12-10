import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import type { MetadataPrisma } from '../prisma.js';
import {
  applyPromotion,
  approvePromotion,
  computeDiff,
  getPromotion,
  listPromotions,
  rejectPromotion,
  requestPromotion,
  revertPromotion,
  type PromotionPrisma,
} from '../services/promotion.service.js';

const RequestBody = z.object({
  source: z.string().min(1).max(64).default('sandbox'),
  changeIds: z.array(z.string()).optional(),
});
const ReasonBody = z.object({ reason: z.string().min(1).max(500) });

export async function registerPromotionsRoutes(app: FastifyInstance, prisma: MetadataPrisma): Promise<void> {
  const db = prisma as unknown as PromotionPrisma;

  await app.register(async (r) => {
    r.get('/promotions', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { status } = request.query as { status?: string };
      return reply.send({ success: true, data: await listPromotions(db, jwt.tenantId, status) });
    });

    r.get('/promotions/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      return reply.send({ success: true, data: await getPromotion(db, jwt.tenantId, id) });
    });

    // The diff a reviewer reads before approving.
    r.get('/promotions/:id/diff', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      const promotion = await getPromotion(db, jwt.tenantId, id);
      const changeIds = (promotion.changeIds as string[]) ?? [];
      const changes = await db.metadataChange.findMany({ where: { tenantId: jwt.tenantId, id: { in: changeIds } } });
      const current = await computeDiff(db, jwt.tenantId, changes);
      return reply.send({
        success: true,
        data: { promotionId: id, status: promotion.status, reviewed: promotion.diff, current },
      });
    });

    r.post('/promotions', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const parsed = RequestBody.safeParse(request.body ?? {});
      if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
      const jwt = request.user as JwtPayload;
      const promotion = await requestPromotion(db, {
        tenantId: jwt.tenantId,
        source: parsed.data.source,
        requestedBy: jwt.sub,
        changeIds: parsed.data.changeIds,
      });
      return reply.code(201).send({ success: true, data: promotion });
    });

    r.post('/promotions/:id/approve', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      return reply.send({ success: true, data: await approvePromotion(db, jwt.tenantId, id, jwt.sub) });
    });

    r.post('/promotions/:id/reject', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const parsed = ReasonBody.safeParse(request.body);
      if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      return reply.send({
        success: true,
        data: await rejectPromotion(db, jwt.tenantId, id, jwt.sub, parsed.data.reason),
      });
    });

    r.post('/promotions/:id/apply', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      return reply.send({ success: true, data: await applyPromotion(db, jwt.tenantId, id, jwt.sub) });
    });

    r.post('/promotions/:id/revert', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      return reply.send({ success: true, data: await revertPromotion(db, jwt.tenantId, id, jwt.sub) });
    });
  });
}
