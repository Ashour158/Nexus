import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { createRepStepsService } from '../services/rep-steps.service.js';

const enroll = z.object({
  restartFrom: z.string().datetime().optional(),
  cadenceId: z.string().cuid(), objectId: z.string().cuid(),
  objectType: z.enum(['CONTACT', 'LEAD']), startStep: z.number().int().positive().default(1),
});
const outcome = z.object({
  disposition: z.enum(['Connected', 'No answer', 'Voicemail', 'Busy', 'Sent', 'Completed', 'Skipped']),
});

function owner(req: FastifyRequest) {
  const { sub, tenantId } = (req as FastifyRequest & { user: JwtPayload }).user;
  return { ownerId: sub, tenantId };
}

export async function registerRepStepsRoutes(app: FastifyInstance, steps: ReturnType<typeof createRepStepsService>) {
  const read = { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) };
  app.get('/api/v1/rep-steps/templates', read, async req => ({
    success: true, data: await steps.templates(owner(req).tenantId),
  }));
  app.get('/api/v1/rep-steps', read, async req => {
    const query = z.object({
      page: z.coerce.number().int().positive().max(100000).optional(),
      afterAt: z.string().datetime().optional(), afterId: z.string().cuid().optional(),
    }).refine(q => Boolean(q.afterId) === Boolean(q.afterAt) && !(q.afterId && q.page)).parse(req.query);
    const cursor = query.afterId && query.afterAt ? { id: query.afterId, scheduledAt: new Date(query.afterAt) } : undefined;
    return { success: true, data: await steps.list(owner(req), query.page, cursor) };
  });
  app.post('/api/v1/rep-steps/enroll', { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.CREATE) }, async (req, reply) => {
    const input = enroll.parse(req.body);
    await requirePermission(input.objectType === 'CONTACT' ? PERMISSIONS.CONTACTS.READ : PERMISSIONS.LEADS.READ)(req, reply);
    if (reply.sent) return;
    const data = await steps.enroll(owner(req), input);
    if (!data) return reply.code(422).send({ success: false, error: { message: 'Choose an active cadence with an actionable step.' } });
    return reply.code(201).send({ success: true, data });
  });
  app.post('/api/v1/rep-steps/:id/disposition', { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.UPDATE) }, async (req, reply) => {
    const { id } = z.object({ id: z.string().cuid() }).parse(req.params);
    const { disposition } = outcome.parse(req.body);
    const saved = await steps.dispose(owner(req), id, disposition);
    if (!saved) return reply.code(409).send({ success: false, error: { message: 'This step is no longer due. Refresh the queue.' } });
    return { success: true, data: { id } };
  });
}
