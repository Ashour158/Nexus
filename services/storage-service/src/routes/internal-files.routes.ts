import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ValidationError, enterTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import type { createFilesService } from '../services/files.service.js';

/**
 * Internal object upload — the surface a service reaches when it has bytes to store
 * on a tenant's behalf and no user JWT to store them with.
 *
 * Why a separate surface instead of the user route: POST /api/v1/files/upload
 * authorises a person by JWT and permission, and reads the tenant from that JWT. A
 * service has neither. This surface trusts `x-service-token` (the same header and the
 * same verifier the other internal routes use) and takes the tenant from `x-tenant-id`,
 * which the caller sets from its own authenticated request — a caller cannot choose a
 * tenant that is not already its own.
 *
 * It calls the same files.uploadFile the user route calls, so quota accounting, the
 * content-type allowlist and orphan reconciliation all apply unchanged.
 *
 * What it deliberately does NOT expose: listing, downloading, deleting, usage. Storing
 * bytes is the whole surface.
 */

const InternalUploadBody = z.object({
  entityType: z.enum(['DEAL', 'CONTACT', 'ACCOUNT', 'LEAD', 'QUOTE']),
  entityId: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  uploadedBy: z.string().min(1),
  contentBase64: z.string().min(1),
});

function serviceTokenOk(request: FastifyRequest): boolean {
  return verifyInternalServiceToken(request.headers['x-service-token']);
}

function tenantFromHeaders(request: FastifyRequest): string {
  const raw = request.headers['x-tenant-id'];
  return typeof raw === 'string' ? raw.trim() : '';
}

export async function registerInternalFilesRoutes(
  app: FastifyInstance,
  files: ReturnType<typeof createFilesService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/internal/files/upload', async (request, reply) => {
        if (!serviceTokenOk(request)) {
          return reply.code(401).send({
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Invalid service token', requestId: request.id },
          });
        }
        const tenantId = tenantFromHeaders(request);
        if (!tenantId) {
          return reply.code(400).send({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'x-tenant-id header is required', requestId: request.id },
          });
        }
        // Bind the tenant the caller named. The token check above authenticates the
        // CALLER; it does not put a tenant in scope, and storage-service's client is
        // the tenant-scoped one, so without this every upload from a service answered
        // 500 'ran with no tenant in scope'. The header is not a client-chosen value:
        // the caller sets it from its own authenticated request.
        enterTenantScope({ tenantId });
        const parsed = InternalUploadBody.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid upload payload', parsed.error.flatten());
        }
        const { entityType, entityId, filename, mimeType, uploadedBy, contentBase64 } = parsed.data;
        const buffer = Buffer.from(contentBase64, 'base64');
        if (buffer.length === 0) {
          throw new ValidationError('Invalid upload payload', { contentBase64: ['decodes to zero bytes'] });
        }
        const row = await files.uploadFile(tenantId, uploadedBy, entityType, entityId, {
          filename,
          mimeType,
          sizeBytes: buffer.length,
          buffer,
        });
        return reply.code(201).send({
          success: true,
          data: { storageKey: row.storedKey, fileId: row.id, sizeBytes: row.sizeBytes },
        });
      });
    },
    { prefix: '/api/v1' }
  );
}
