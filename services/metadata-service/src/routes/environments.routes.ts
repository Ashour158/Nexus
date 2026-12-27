import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import type { MetadataPrisma } from '../prisma.js';
import { ensureEnvironments } from '../services/environment.service.js';
import { discardChanges, recordChange } from '../services/promotion.service.js';
import type { PromotionPrisma } from '../services/promotion.service.js';

const ChangeBody = z.object({
  objectType: z.enum(['customField', 'validationRule', 'pageLayout', 'layoutRule']),
  operation: z.enum(['create', 'update', 'delete']),
  before: z.record(z.string(), z.unknown()).optional(),
  after: z.record(z.string(), z.unknown()).optional(),
});

export async function registerEnvironmentsRoutes(app: FastifyInstance, prisma: MetadataPrisma): Promise<void> {
  const db = prisma as unknown as PromotionPrisma;

  await app.register(async (r) => {
    // Every tenant gets production + a non-production environment, created on
    // first read so no migration step is needed per tenant.
    r.get('/environments', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const environments = await ensureEnvironments(db, jwt.tenantId);
      return reply.send({ success: true, data: environments });
    });

    r.get(
      '/environments/:environment/changes',
      { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
      async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { environment } = request.params as { environment: string };
        const { status } = request.query as { status?: string };
        const environments = await ensureEnvironments(db, jwt.tenantId);
        const env = environments.find((e) => e.name === environment);
        if (!env) throw new ValidationError(`environment '${environment}' does not exist`);
        const changes = await db.metadataChange.findMany({
          where: { tenantId: jwt.tenantId, environmentId: env.id, ...(status ? { status } : {}), ...(status === 'pending' && (request.query as {available?:string}).available === 'true' ? {promotionId:null} : {}) },
          orderBy: { createdAt: 'desc' },
          take: 200,
        });
        return reply.send({ success: true, data: changes });
      }
    );

    // Staging a change is the only way metadata is edited; the production
    // environment is refused here rather than at apply time.
    r.post(
      '/environments/:environment/changes',
      { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
      async (request, reply) => {
        const parsed = ChangeBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const { environment } = request.params as { environment: string };
        const change = await recordChange(db, {
          tenantId: jwt.tenantId,
          environment,
          objectType: parsed.data.objectType,
          operation: parsed.data.operation,
          before: parsed.data.before as Record<string, unknown> | undefined,
          after: parsed.data.after as Record<string, unknown> | undefined,
        });
        return reply.code(201).send({ success: true, data: change });
      }
    );

    r.post(
      '/environments/:environment/changes/discard',
      { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
      async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { environment } = request.params as { environment: string };
        const body = (request.body ?? {}) as { changeIds?: string[] };
        const result = await discardChanges(db, jwt.tenantId, environment, jwt.sub, body.changeIds);
        return reply.send({ success: true, data: result });
      }
    );
  });
}
