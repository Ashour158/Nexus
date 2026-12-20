import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { DataPrisma } from '../prisma.js';
import { createAuditService } from '../services/audit.service.js';
import { createExportService } from '../services/export.service.js';

const ParamsSchema = z.object({ module: z.string().min(1) });
const BodySchema = z.object({
  format: z.enum(['csv', 'json']).default('csv'),
  filters: z.record(z.string(), z.unknown()).optional(),
  columns: z.array(z.string()).optional(),
});

// New generic export: module lives in the body and a `format` (csv|json) is
// selectable. `filter` is accepted as an alias for `filters`.
const GenericBodySchema = z.object({
  module: z.string().min(1),
  filter: z.record(z.string(), z.unknown()).optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
  columns: z.array(z.string()).optional(),
  format: z.enum(['csv', 'json']).default('csv'),
});

export async function registerExportRoutes(app: FastifyInstance, prisma: DataPrisma) {
  const service = createExportService(prisma);
  const audit = createAuditService(prisma);
  type Actor = { tenantId: string; sub: string; roles?: string[] };
  // Commit a non-PII receipt before any bytes are sent. A failed audit
  // operation must not silently release an unaudited export.
  const receipt = (actor: Actor, requestId: string, module: string, file: { format: string; rowCount: number }, moduleId?: unknown) =>
    audit.log(actor.tenantId, 'data-exchange', requestId, 'export.prepared', null,
      JSON.stringify({ schemaVersion: 1, module, format: file.format, rows: file.rowCount,
        ...(module === 'custom-records' ? { moduleId } : {}) }), actor.sub);

  app.post('/api/v1/export/:module', { preHandler: requirePermission(PERMISSIONS.DATA.EXPORT) }, async (request, reply) => {
    const { module } = ParamsSchema.parse(request.params);
    const body = BodySchema.parse(request.body);
    const user = (request as any).user as Actor;
    if (!user.sub) return reply.code(401).send({ error: 'Sign in to export.' });
    const file = await service.exportData(
      user.tenantId,
      module,
      body.filters,
      body.columns,
      body.format,
      request.headers.authorization,
      user
    );
    await receipt(user, request.id, module, file, body.filters?.moduleId);
    reply.header('Cache-Control', 'private, no-store')
      .header('Content-Type', file.contentType)
      .header('Content-Disposition', `attachment; filename="${module}-export.${file.format}"`);
    return reply.send(file.payload);
  });

  app.post('/api/v1/export', { preHandler: requirePermission(PERMISSIONS.DATA.EXPORT) }, async (request, reply) => {
    const body = GenericBodySchema.parse(request.body);
    const user = (request as any).user as Actor;
    if (!user.sub) return reply.code(401).send({ error: 'Sign in to export.' });
    const result = await service.exportData(
      user.tenantId,
      body.module,
      body.filter ?? body.filters,
      body.columns,
      body.format,
      request.headers.authorization,
      user
    );
    await receipt(user, request.id, body.module, result, (body.filter ?? body.filters)?.moduleId);
    reply.header('Cache-Control', 'private, no-store');
    const ext = result.format === 'json' ? 'json' : 'csv';
    reply
      .header('Content-Type', result.contentType)
      .header('Content-Disposition', `attachment; filename="${body.module}-export.${ext}"`);
    return reply.send(result.payload);
  });
}
