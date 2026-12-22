import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { checkPermission, PERMISSIONS, requirePermission } from '@nexus/service-utils';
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
    let data;
    try {
      data = await portal.getPortalContext(token, reqCtx(request));
    } catch (err) {
      // The entity could not be read from its owning service. That is an outage, not an
      // expired link and not an empty record: say so, and log it.
      request.log.error({ err }, 'portal context: entity read failed');
      return reply.code(502).send({
        success: false,
        error: { code: 'ENTITY_READ_FAILED', message: 'Could not load this portal page', requestId: request.id },
      });
    }
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal link expired or invalid', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  app.post('/portal/:token/accept', async (request, reply) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(request.params);
    let data;
    try {
      const body = z.object({
        version: z.number().int().positive().optional(),
        signerName: z.string().trim().min(1).max(200).optional(),
        signerTitle: z.string().trim().min(1).max(200).optional(),
        signedAt: z.string().datetime({ offset: true }).optional(),
      }).parse(request.body ?? {});
      data = await portal.accept(token, reqCtx(request), body.version, {
        ...(body.signerName && { signerName: body.signerName }),
        ...(body.signerTitle && { signerTitle: body.signerTitle }),
        ...(body.signedAt && { clientSignedAt: body.signedAt }),
      });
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
    let ctx;
    try {
      ctx = await portal.getPortalContext(token, rc);
    } catch (err) {
      request.log.error({ err }, 'portal download: entity read failed');
      return reply.code(502).send({
        success: false,
        error: { code: 'ENTITY_READ_FAILED', message: 'Could not load this portal page', requestId: request.id },
      });
    }
    if (!ctx) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal link expired or invalid', requestId: request.id } });
    if (ctx.entityType !== 'QUOTE') return reply.code(404).send({ success: false });
    const documentUrl = process.env.DOCUMENT_SERVICE_URL ?? 'http://localhost:3016';
    // The internal route: a portal caller has no user JWT, so the document service
    // reads the quote with its own mesh token and this tenant, and renders it with the
    // same template the user route uses. The user route forwards a person's JWT to
    // finance, which a portal does not have - posting the mesh token there got a 401
    // that surfaced to the customer as a broken download.
    const res = await fetch(`${documentUrl}/api/v1/internal/documents/quotes/${encodeURIComponent(ctx.entityId)}/pdf`, {
      headers: {
        'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
        'x-tenant-id': ctx.tenantId,
      },
    });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('application/pdf')) {
      request.log.error(
        { entityId: ctx.entityId, status: res.status },
        'portal download: document service could not produce the quote PDF'
      );
      return reply.code(502).send({
        success: false,
        error: {
          code: 'BAD_GATEWAY',
          message: `Could not generate PDF (status ${res.status})`,
          requestId: request.id,
        },
      });
    }
    if (!await portal.recordDownload(token, rc)) return reply.code(404).send({ success: false, error: 'Portal link expired or invalid' });
    return reply.header('cache-control', 'private, no-store').header('content-type', 'application/pdf').send(Buffer.from(await res.arrayBuffer()));
  });

  app.post('/api/v1/portal/tokens', async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string; permissions?: string[] } }).user;
    const admin = checkPermission(user.permissions ?? [], PERMISSIONS.SETTINGS.UPDATE);
    if (!admin && (!user.sub || !checkPermission(user.permissions ?? [], PERMISSIONS.QUOTES.SEND))) {
      return reply.code(403).send({ success: false, error: 'Quote sharing permission required' });
    }
    const body = z
      .object({
        entityType: z.literal('QUOTE'),
        entityId: z.string().min(1),
        expiresInDays: z.number().int().positive().default(30),
      })
      .parse(request.body);
    return reply.code(201).send({
      success: true,
      data: await portal.createToken(user.tenantId, body.entityType, body.entityId, user.sub, body.expiresInDays, !admin),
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
