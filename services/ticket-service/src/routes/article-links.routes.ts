import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { ArticleLinksService } from '../services/article-links.service.js';

const TicketId = z.object({ id: z.string().min(1) });
const ArticleRef = z.object({
  id: z.string().min(1),
  articleId: z.string().min(1),
});
const LinkBody = z.object({
  articleId: z.string().min(1),
  note: z.string().max(500).nullable().optional(),
});

function ctx(request: FastifyRequest) {
  const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
  return { tenantId: user.tenantId, actorId: user.sub };
}

function ticketNotFound(reply: any, request: FastifyRequest) {
  return reply.code(404).send({
    success: false,
    error: { code: 'NOT_FOUND', message: 'Ticket not found', requestId: request.id },
  });
}

/**
 * Knowledge-base articles attached to a ticket.
 *
 * Reads hydrate titles through knowledge-service; when that call fails the
 * response still returns the links with `hydrated: false` (see
 * article-links.service.ts). Nothing here can make a ticket fail to load.
 */
export async function registerArticleLinkRoutes(
  app: FastifyInstance,
  links: ArticleLinksService
): Promise<void> {
  const R = PERMISSIONS.TICKETS;

  app.get(
    '/api/v1/tickets/articles/most-linked',
    { preHandler: requirePermission(R.READ) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      return reply.send({ success: true, data: await links.mostLinked(tenantId) });
    }
  );

  app.get(
    '/api/v1/tickets/:id/articles',
    { preHandler: requirePermission(R.READ) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const { id } = TicketId.parse(request.params);
      const result = await links.list(tenantId, id);
      return reply.send({ success: true, ...result });
    }
  );

  app.post(
    '/api/v1/tickets/:id/articles',
    { preHandler: requirePermission(R.UPDATE) },
    async (request, reply) => {
      const { tenantId, actorId } = ctx(request);
      const { id } = TicketId.parse(request.params);
      const body = LinkBody.safeParse(request.body);
      if (!body.success) throw new ValidationError('Invalid article link', body.error.flatten());
      const link = await links.link(tenantId, id, body.data.articleId, actorId, body.data.note ?? null);
      if (!link) return ticketNotFound(reply, request);
      return reply.code(201).send({ success: true, data: link });
    }
  );

  app.delete(
    '/api/v1/tickets/:id/articles/:articleId',
    { preHandler: requirePermission(R.UPDATE) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const params = ArticleRef.safeParse(request.params);
      if (!params.success) throw new ValidationError('Invalid article link', params.error.flatten());
      const removed = await links.unlink(tenantId, params.data.id, params.data.articleId);
      if (!removed) return ticketNotFound(reply, request);
      return reply.send({
        success: true,
        data: { ticketId: params.data.id, articleId: params.data.articleId, deleted: true },
      });
    }
  );
}
