import { workspaceForecast } from '../lib/aggregate-access.js';
import { writablePeriod } from '../lib/forecast-period.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createForecastsService } from '../services/forecasts.service.js';

const amount = z.union([z.string().regex(/^\d{1,16}(?:\.\d{1,2})?$/), z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)]);
const ForecastBody = z.object({
  period: z.string().min(1),
  commitAmount: amount,
  bestCaseAmount: amount,
  pipelineAmount: amount,
  commentary: z.string().trim().max(4000).nullish().transform(value => value || undefined),
});
const ReviewBody = z.object({
  adjustedCommit: z.union([z.string(), z.number()]).optional(),
  adjustedBest: z.union([z.string(), z.number()]).optional(),
  note: z.string().optional(),
});

export async function registerForecastsRoutes(
  app: FastifyInstance,
  forecasts: ReturnType<typeof createForecastsService>
): Promise<void> {
  app.get('/api/v1/forecasts', { preHandler: requirePermission(PERMISSIONS.DEALS.READ) }, async (request, reply) => {
    const { tenantId, sub } = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const query = z.object({ period: z.string().optional(), ownerId: z.string().optional() }).parse(request.query);
    return reply.send({ success: true, data: await forecasts.listSubmissions(tenantId, query.period, sub) });
  });

  app.post('/api/v1/forecasts', { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const body = ForecastBody.parse(request.body);
    if (!writablePeriod(body.period)) return reply.code(409).send({ success: false, error: 'Choose a dated, open period' });
    try {
      const data = await forecasts.submitForecast(user.tenantId, user.sub, body.period, body);
      return reply.code(201).send({ success: true, data });
    } catch (err) {
      if ((err as Error).message === 'Forecast period is closed or undated') return reply.code(409).send({ success: false, error: 'Period frozen' });
      if ((err as { code?: string }).code !== 'P2002') throw err;
      return reply.code(409).send({ success: false, error: 'Your original forecast is locked. Ask your manager to record an override.' });
    }
  });

  app.get('/api/v1/forecasts/rollup', { preHandler: workspaceForecast }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const query = z.object({ period: z.string().min(1) }).parse(request.query);
    return reply.send({ success: true, data: await forecasts.getRollup(tenantId, query.period) });
  });

  app.post('/api/v1/forecasts/:id/review', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const body = ReviewBody.parse(request.body);
    const data = await forecasts.reviewForecast(user.tenantId, id, user.sub, body);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Submission not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  // ─── ForecastReview lifecycle (SUBMITTED → APPROVED | ADJUSTED) ────────────

  // Open a review in SUBMITTED state for a submission.
  app.post('/api/v1/forecasts/:id/reviews', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const data = await forecasts.openReview(user.tenantId, id, user.sub);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Submission not found', requestId: request.id } });
    return reply.code(201).send({ success: true, data });
  });

  // Approve an open review.
  app.post('/api/v1/forecasts/reviews/:reviewId/approve', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const { reviewId } = z.object({ reviewId: z.string().cuid() }).parse(request.params);
    const body = z.object({ note: z.string().optional() }).parse(request.body ?? {});
    const result = await forecasts.transitionReview(user.tenantId, reviewId, user.sub, 'APPROVED', body);
    if (!result.ok) {
      const code = result.reason === 'NOT_FOUND' ? 404 : 409;
      return reply.code(code).send({ success: false, error: { code: result.reason, message: `Review ${result.reason === 'NOT_FOUND' ? 'not found' : 'cannot be approved from its current state'}`, requestId: request.id } });
    }
    return reply.send({ success: true, data: result.review });
  });

  // Adjust an open review (requires at least one adjusted amount).
  app.post('/api/v1/forecasts/reviews/:reviewId/adjust', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const { reviewId } = z.object({ reviewId: z.string().cuid() }).parse(request.params);
    const body = ReviewBody.parse(request.body);
    const result = await forecasts.transitionReview(user.tenantId, reviewId, user.sub, 'ADJUSTED', body);
    if (!result.ok) {
      const code = result.reason === 'NOT_FOUND' ? 404 : 409;
      return reply.code(code).send({ success: false, error: { code: result.reason, message: `Review ${result.reason === 'NOT_FOUND' ? 'not found' : 'cannot be adjusted (already decided or missing adjusted amounts)'}`, requestId: request.id } });
    }
    return reply.send({ success: true, data: result.review });
  });
}
