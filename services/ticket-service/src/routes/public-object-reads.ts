import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { runInTenantScope, verifyInternalServiceToken, NexusError } from '@nexus/service-utils';
import type { TicketPrisma } from '../prisma.js';

type Page = {
  where: { tenantId: string; id?: string | { gt: string } };
  take: number;
  orderBy: { id: 'asc' };
};

const query = z.object({
  limit: z.coerce.number().int().min(1).max(201).default(26),
  afterId: z.string().min(1).max(200).optional(),
}).strict();

/** Closed projections. Never return an unrestricted ORM model through the integration gateway. */
export async function registerPublicObjectReads(app: FastifyInstance, prisma: TicketPrisma) {
  const resources = {
    tickets: (args: Page) => prisma.ticket.findMany({
      ...args, where: { deletedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        number: true, accountId: true, subject: true, status: true, priority: true, type: true, channel: true, firstRespondedAt: true, resolvedAt: true, closedAt: true },
    }),
  };
  const params = z.object({ id: z.string().min(1).max(200) });
  const handle = async (req: FastifyRequest, resource: keyof typeof resources, id?: string) => {
    if (!verifyInternalServiceToken(req.headers['x-service-token'])) throw new NexusError('UNAUTHORIZED', 'Invalid service token', 401);
    const tenantId = req.headers['x-tenant-id'];
    if (typeof tenantId !== 'string' || !tenantId.trim()) throw new NexusError('BAD_REQUEST', 'Tenant required', 400);
    const { limit, afterId } = query.parse(req.query);
    const rows = await runInTenantScope({ tenantId }, async (): Promise<unknown[]> => resources[resource]({
      where: { tenantId, ...(id ? { id } : afterId ? { id: { gt: afterId } } : {}) },
      take: id ? 1 : limit, orderBy: { id: 'asc' },
    }));
    if (id && !rows.length) throw new NexusError('NOT_FOUND', 'Record not found', 404);
    return { success: true, data: id ? rows[0] : rows };
  };

  app.get('/api/v1/internal/public/objects/tickets', async req => handle(req, 'tickets'));
  app.get('/api/v1/internal/public/objects/tickets/:id', async req => handle(req, 'tickets', params.parse(req.params).id));
}
