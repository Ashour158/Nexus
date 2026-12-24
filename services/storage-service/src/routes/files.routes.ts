import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, ForbiddenError, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import type { createFilesService } from '../services/files.service.js';

const EntityParams = z.object({
  entityType: z.enum(['DEAL', 'CONTACT', 'ACCOUNT', 'LEAD', 'QUOTE']),
  entityId: z.string().min(1),
});

// Library operators keep their existing grants. For record-level users, ask CRM
// to apply its own sharing/tenant filters with the original user credential.
async function recordAccess(request: FastifyRequest, type: string, id: string, write = false) {
  const jwt = request.user as JwtPayload;
  const permissions = jwt.permissions ?? [];
  if (checkPermission(permissions, write ? PERMISSIONS.SETTINGS.UPDATE : PERMISSIONS.SETTINGS.READ)) return;
  const module = ({ DEAL:'deals', LEAD:'leads', CONTACT:'contacts', ACCOUNT:'accounts' } as Record<string,string>)[type];
  const authorization = request.headers.authorization;
  if (!authorization || !module || !/^[a-z0-9_-]{1,128}$/i.test(id) ||
      !checkPermission(permissions, module + (write ? ':update' : ':read'))) throw new ForbiddenError();
  const url = new URL('/api/v1/' + module + '/' + id, process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001');
  const response = await fetch(url, { headers: { authorization }, redirect:'error', signal:AbortSignal.timeout(5000) });
  if (!response.ok) throw new ForbiddenError();
  const json = await response.json() as {data?:{id?:string}};
  if (json.data?.id !== id) throw new ForbiddenError();
}

export async function registerFilesRoutes(
  app: FastifyInstance,
  files: ReturnType<typeof createFilesService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.post(
        '/files/upload',
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          let buffer: Buffer | null = null;
          let filename = 'upload.bin';
          let mimetype = 'application/octet-stream';
          let entityType: string | undefined;
          let entityId: string | undefined;
          const parts = request.parts();
          for await (const part of parts) {
            if (part.type === 'file' && part.fieldname === 'file') {
              const chunks: Buffer[] = [];
              for await (const ch of part.file) {
                chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
              }
              buffer = Buffer.concat(chunks);
              filename = part.filename || filename;
              mimetype = part.mimetype || mimetype;
            } else if (part.type === 'field') {
              if (part.fieldname === 'entityType') entityType = String(part.value);
              if (part.fieldname === 'entityId') entityId = String(part.value);
            }
          }
          if (!buffer) {
            throw new ValidationError('Invalid multipart', { file: ['required'] });
          }
          if (!entityType || !entityId) {
            throw new ValidationError('Invalid fields', { entityType: ['required'], entityId: ['required'] });
          }
          const parsed = z
            .object({ entityType: EntityParams.shape.entityType, entityId: z.string() })
            .safeParse({ entityType, entityId });
          if (!parsed.success) throw new ValidationError('Invalid fields', parsed.error.flatten());
          await recordAccess(request, parsed.data.entityType, parsed.data.entityId, true);
          const row = await files.uploadFile(jwt.tenantId, jwt.sub, parsed.data.entityType, parsed.data.entityId, {
            filename,
            mimeType: mimetype,
            sizeBytes: buffer.length,
            buffer,
          });
          return reply.code(201).send({ success: true, data: row });
        }
      );

      r.get(
        '/files/usage',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const data = await files.getUsage(jwt.tenantId);
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/files',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const q = z.object({
            limit: z.coerce.number().min(1).max(200).optional(),
            offset: z.coerce.number().min(0).optional(),
            entityType: z.string().optional(),
          }).parse(request.query);
          const rows = await files.listAllFiles(jwt.tenantId, q);
          return reply.send({ success: true, data: rows });
        }
      );

      r.get(
        '/files/:entityType/:entityId',
        async (request, reply) => {
          const p = EntityParams.parse(request.params);
          const jwt = request.user as JwtPayload;
          await recordAccess(request, p.entityType, p.entityId);
          const rows = await files.listFiles(jwt.tenantId, p.entityType, p.entityId);
          return reply.send({ success: true, data: rows });
        }
      );

      r.get('/files/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
        const {id} = z.object({id:z.string().min(1)}).parse(request.params);
        const data = await files.metadata((request.user as JwtPayload).tenantId, id);
        return reply.header('Cache-Control','private, no-store').send({ success:true, data });
      });

      r.get('/files/:id/content', async (request, reply) => {
        const {id} = z.object({id:z.string().min(1)}).parse(request.params);
        const row = await files.metadata((request.user as JwtPayload).tenantId, id);
        await recordAccess(request, row.entityType, row.entityId);
        const file = await files.download((request.user as JwtPayload).tenantId, id);
        const name = encodeURIComponent(file.filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
        return reply.type('application/octet-stream')
          .header('Cache-Control','private, no-store')
          .header('X-Content-Type-Options','nosniff')
          .header('Content-Disposition', "attachment; filename*=UTF-8''" + name)
          .send(file.stream);
      });

      r.get(
        '/files/:id/download-url',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string() }).parse(request.params);
          const q = z
            .object({ expirySeconds: z.coerce.number().min(60).max(86400).optional() })
            .parse(request.query);
          const jwt = request.user as JwtPayload;
          const result = await files.getDownloadUrl(jwt.tenantId, id, q.expirySeconds ?? 3600);
          return reply.send({ success: true, data: result });
        }
      );

      r.delete(
        '/files/:id',
        // The service enforces tenant and uploader/admin ownership. Recheck
        // current record access for uploaders before allowing removal.
        async (request, reply) => {
          const { id } = z.object({ id: z.string() }).parse(request.params);
          const jwt = request.user as JwtPayload;
          const roles = jwt.roles ?? [];
          if (!roles.includes('ADMIN') && !roles.includes('SUPER_ADMIN')) {
            const row = await files.metadata(jwt.tenantId, id);
            if (row.uploadedBy !== jwt.sub) throw new ForbiddenError();
            await recordAccess(request, row.entityType, row.entityId, true);
          } else if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.UPDATE)) {
            throw new ForbiddenError();
          }
          await files.deleteFile(jwt.tenantId, id, jwt.sub, jwt.roles ?? []);
          return reply.send({ success: true, data: { id, deleted: true } });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
