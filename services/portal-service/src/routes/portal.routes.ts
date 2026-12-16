import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { FastifyRequest } from 'fastify';
import { createPortalService, IllegalPortalTransitionError, PortalQuoteChangedError } from '../services/portal.service.js';

/** Capture ip / user-agent from the request for the portal audit trail. */
function reqCtx(request: FastifyRequest): { ipAddress: string | null; userAgent: string | null } {
  const ua = request.headers['user-agent'];
  return {
    ipAddress: request.ip ?? null,
    userAgent: typeof ua === 'string' ? ua : null,
  };
}

export async function registerPortalRoutes(
  app: FastifyInstance,
  portal: ReturnType<typeof createPortalService>
): Promise<void> {
  app.get('/portal/:token', async (request, reply) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(request.params);
    const data = await portal.getPortalContext(token, reqCtx(request));
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal link expired or invalid', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  app.post('/portal/:token/accept', async (request, reply) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(request.params);
    let data;
    try {
      const { version } = z.object({ version: z.number().int().positive().optional() }).parse(request.body ?? {});
      data = await portal.accept(token, reqCtx(request), version);
    } catch (err) {
      if (err instanceof PortalQuoteChangedError) {
        return reply.code(409).send({ success: false, error: { code: 'QUOTE_CHANGED', message: 'Refresh this quote before responding.', requestId: request.id } });
      }
      if (err instanceof IllegalPortalTransitionError) {
        return reply.code(409).send({ success: false, error: { code: 'ILLEGAL_TRANSITION', message: err.message, requestId: request.id } });
      }
      throw err;
    }
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal link expired or invalid', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  app.post('/portal/:token/reject', async (request, reply) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(request.params);
    const body = z.object({ reason: z.string().max(1000).optional(), version: z.number().int().positive().optional() }).parse(request.body ?? {});
    let data;
    try {
      data = await portal.reject(token, body.reason, reqCtx(request), body.version);
    } catch (err) {
      if (err instanceof PortalQuoteChangedError) {
        return reply.code(409).send({ success: false, error: { code: 'QUOTE_CHANGED', message: 'Refresh this quote before responding.', requestId: request.id } });
      }
      if (err instanceof IllegalPortalTransitionError) {
        return reply.code(409).send({ success: false, error: { code: 'ILLEGAL_TRANSITION', message: err.message, requestId: request.id } });
      }
      throw err;
    }
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal link expired or invalid', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  app.get('/portal/:token/download', async (request, reply) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(request.params);
    const rc = reqCtx(request);
    const ctx = await portal.getPortalContext(token, rc);
    if (!ctx) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal link expired or invalid', requestId: request.id } });
    const quote = ctx.entityData as { status?: string } | null;
    if (ctx.entityType !== 'QUOTE' || !quote || !['SENT', 'VIEWED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CONVERTED'].includes(quote.status ?? '')) {
      return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Quote unavailable', requestId: request.id } });
    }
    const documentUrl = process.env.DOCUMENT_SERVICE_URL ?? 'http://localhost:3016';
    const res = await fetch(`${documentUrl}/api/v1/internal/documents/portal-quote`, {
      method: 'POST',
      headers: { 'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...quote, companyName: ctx.branding.companyName }),
    });
    if (!res.ok) return reply.code(502).send({ success: false, error: { code: 'BAD_GATEWAY', message: 'Could not generate PDF', requestId: request.id } });
    await portal.recordAction(token, 'downloaded', undefined, undefined, undefined, rc);
    return reply.header('content-type', 'application/pdf').send(Buffer.from(await res.arrayBuffer()));
  });

  app.post('/api/v1/portal/tokens', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const body = z
      .object({
        entityType: z.enum(['QUOTE', 'CONTRACT', 'INVOICE', 'ACCOUNT']),
        entityId: z.string().min(1),
        expiresInDays: z.number().int().positive().default(30),
      })
      .parse(request.body);
    return reply.code(201).send({
      success: true,
      data: await portal.createToken(user.tenantId, body.entityType, body.entityId, user.sub, body.expiresInDays),
    });
  });

  app.get('/api/v1/portal/tokens', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const query = z.object({ entityId: z.string().optional() }).parse(request.query);
    return reply.send({ success: true, data: await portal.listTokens(tenantId, query.entityId) });
  });

  app.delete('/api/v1/portal/tokens/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    return reply.send({ success: true, data: await portal.deleteToken(tenantId, id) });
  });

  app.get('/api/v1/portal/branding', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    return reply.send({ success: true, data: await portal.getBranding(tenantId) });
  });

  app.patch('/api/v1/portal/branding', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const body = z.object({ logoUrl: z.string().nullable().optional(), primaryColor: z.string().optional(), companyName: z.string().nullable().optional() }).parse(request.body);
    return reply.send({ success: true, data: await portal.updateBranding(tenantId, body) });
  });
}
