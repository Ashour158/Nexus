import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { requirePermission, PERMISSIONS } from '@nexus/service-utils';
import { z } from 'zod';
import type { FinancePrisma } from '../prisma.js';
import { commercialScope } from '../lib/order-access.js';

// As on the order and quote detail routes, neither absence nor an inaccessible
// owner may reveal whether a record exists in another seller's book.
export function registerRecordVisibility(app: FastifyInstance, prisma: FinancePrisma) {
  const visibility = (resource: 'orders' | 'quotes') =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = z.object({ id: z.string().min(1).max(128) }).parse(request.params);
      const jwt = request.user as JwtPayload;
      const { owners, hierarchyUnavailable } = await commercialScope(jwt, PERMISSIONS.QUOTES.READ);
      const where = { tenantId: jwt.tenantId, id, ...(owners && { ownerId: { in: owners } }) };
      const select = { id: true };
      const row = resource === 'orders'
        ? await prisma.salesOrder.findFirst({ where, select })
        : await prisma.quote.findFirst({ where, select });
      if (!row && hierarchyUnavailable) {
        return reply.code(503).send({ success: false, error: { code:'UNAVAILABLE',
          message:'Team membership could not be verified.', requestId:request.id } });
      }
      return reply.header('cache-control', 'private, no-store').send({ success: true, data: { readable: !!row } });
    };
  app.get('/api/v1/orders/:id/visibility', { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) }, visibility('orders'));
  app.get('/api/v1/quotes/:id/visibility', { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) }, visibility('quotes'));
}
