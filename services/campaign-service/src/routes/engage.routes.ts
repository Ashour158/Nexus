import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { createEngageService } from '../services/engage.service.js';

const Params = z.object({ id: z.string().min(1) });
const Body = z.object({
  tenantId: z.string().min(1),
  entityId: z.string().min(1),
  entityType: z.string().optional(),
  email: z.string().optional(),
  journeyId: z.string().optional(),
  executionId: z.string().optional(),
});

/**
 * Internal route: the workflow engine recording a marketing send.
 *
 * It is not a user route. It takes no user token and refuses any caller that does
 * not present the internal service token, so a browser cannot mark people as
 * reached by a campaign.
 */
export async function registerEngageRoutes(app: FastifyInstance, engage: ReturnType<typeof createEngageService>) {
  app.post('/api/v1/internal/campaigns/:id/engage', async (request, reply) => {
    const expected = process.env.INTERNAL_SERVICE_TOKEN ?? '';
    const presented = (request.headers['x-internal-token'] as string | undefined) ?? '';
    if (!expected || presented !== expected) {
      return reply.code(401).send({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Internal token required', requestId: request.id },
      });
    }
    const { id } = Params.parse(request.params);
    const body = Body.parse(request.body);
    const data = await engage.engage(body.tenantId, id, body);
    return reply.code(201).send({ success: true, data });
  });
}
