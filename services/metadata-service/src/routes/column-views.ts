import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, checkPermission, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { MetadataPrisma } from '../prisma.js';
import { visibleModules } from '../services/custom-visibility.js';

const columns = z.array(z.string().min(1).max(128)).min(1).max(500)
  .refine(ids => new Set(ids).size === ids.length);
const newView = z.object({ fieldIds: columns, name: z.string().trim().min(1).max(80), shared: z.boolean() }).strict();
const existing = z.object({ version: z.number().int().positive() }).strict();
const endpoint = '/custom-modules/:moduleId/column-views';

function context(request: FastifyRequest) {
  const { tenantId, sub, permissions } = request.user as JwtPayload;
  const { moduleId, viewId } = request.params as { moduleId: string; viewId?: string };
  const personal = 'user:' + sub;
  const canShare = checkPermission(permissions ?? [], PERMISSIONS.SETTINGS.UPDATE);
  return { address: { tenantId, moduleId }, sub, viewId, personal, canShare };
}

export function registerColumnViews(app: FastifyInstance, db: MetadataPrisma) {
  const permission = requirePermission(PERMISSIONS.DATA.READ);
  const visible = async (req: FastifyRequest, reply: FastifyReply) => {
    const jwt = req.user as JwtPayload;
    const { moduleId } = context(req).address;
    if (!jwt.sub || !moduleId || !(await visibleModules(db, jwt, moduleId)).length) {
      return reply.code(404).send({ success: false, error: 'Module unavailable' });
    }
  };
  const access = { preHandler: [permission, visible] };
  async function catalog(address: { tenantId: string; moduleId: string }) {
    const fields = await db.customModuleField.findMany({ where: address, select: { id: true } });
    return new Set(fields.map(field => field.id));
  }
  const conflict = (reply: FastifyReply) =>
    reply.code(409).send({ success: false, error: 'The view or its fields changed. Refresh and try again.' });

  app.get(endpoint, access, async (req, reply) => {
    const { address, personal, canShare } = context(req);
    const [views, fields] = await Promise.all([
      db.customColumnView.findMany({
        where: { ...address, scope: { in: [personal, 'shared'] } },
        select: { id: true, name: true, scope: true, fieldIds: true, version: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }), catalog(address),
    ]);
    return reply.header('Cache-Control', 'private, no-store').send({
      success: true, data: { canShare, views: views.map(({ scope, fieldIds, ...item }) => ({
        ...item, shared: scope === 'shared', fieldIds: fieldIds.filter(id => fields.has(id)),
        changed: fieldIds.some(id => !fields.has(id)),
      })) },
    });
  });

  app.post(endpoint, access, async (req, reply) => {
    const { address, personal, canShare, sub } = context(req);
    const parsed = newView.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ success: false, error: 'Invalid view' });
    const { shared, name, fieldIds } = parsed.data;
    if (shared && !canShare) return reply.code(403).send({ success: false, error: 'Sharing requires settings access' });
    const fields = await catalog(address);
    if (fieldIds.some(id => !fields.has(id))) return conflict(reply);
    try {
      const data = await db.customColumnView.create({
        data: { ...address, name, fieldIds, scope: shared ? 'shared' : personal, updatedBy: sub },
        select: { id: true },
      });
      return reply.code(201).send({ success: true, data });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') return conflict(reply);
      throw err;
    }
  });

  // Check identity, privilege and version in the write itself. A lost response
  // or an outdated browser can never overwrite a newer view.
  for (const method of ['PATCH', 'DELETE'] as const) {
    app.route({ ...access, method, url: endpoint + '/:viewId', handler: async (req, reply) => {
      const { address, personal, canShare, sub, viewId } = context(req);
      const parsed = method === 'PATCH'
        ? existing.extend({ fieldIds: columns }).safeParse(req.body)
        : existing.extend({ version: z.coerce.number().int().positive() }).safeParse(req.query);
      if (!parsed.success || !viewId) return reply.code(400).send({ success: false, error: 'Invalid view' });
      const where = { moduleId: address.moduleId, id: viewId, version: parsed.data.version,
        scope: { in: canShare ? [personal, 'shared'] : [personal] } };
      if (method === 'DELETE') {
        const result = await db.customColumnView.deleteMany({ where: { ...where, tenantId: address.tenantId } });
        if (!result.count) return conflict(reply);
      } else {
        const fields = await catalog(address);
        const { fieldIds } = parsed.data as { version: number; fieldIds: string[] };
        if (fieldIds.some(id => !fields.has(id))) return conflict(reply);
        const result = await db.customColumnView.updateMany({
          where: { ...where, tenantId: address.tenantId },
          data: { fieldIds, updatedBy: sub, version: { increment: 1 } },
        });
        if (!result.count) return conflict(reply);
      }
      return reply.send({ success: true, data: { id: viewId } });
    } });
  }
}
