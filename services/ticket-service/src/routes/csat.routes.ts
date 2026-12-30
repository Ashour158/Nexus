import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { TicketsService } from '../services/tickets.service.js';
import type { CsatService } from '../services/csat.service.js';

const RespondParams = z.object({ token: z.string().min(16).max(200) });

const RespondBody = z.object({
  score: z.coerce.number().int().min(1).max(5),
  comment: z.string().max(2000).optional(),
});

const SummaryQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

function ctx(request: FastifyRequest) {
  const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
  return { tenantId: user.tenantId, actorId: user.sub };
}

/**
 * CSAT routes.
 *
 * `/api/v1/csat/respond/:token` is PUBLIC (added to isPublicRoute in
 * @nexus/service-utils): the customer clicks a link in an email and has no
 * account. The token is the credential, it is single-use, and it expires.
 * Everything else here is tenant-authenticated.
 */
export async function registerCsatRoutes(
  app: FastifyInstance,
  tickets: TicketsService,
  csat: CsatService
): Promise<void> {
  const R = PERMISSIONS.TICKETS;

  app.post('/api/v1/csat/respond/:token', async (request, reply) => {
    const params = RespondParams.safeParse(request.params);
    const body = RespondBody.safeParse(request.body);
    if (!params.success) {
      throw new ValidationError('Invalid survey token', params.error.flatten());
    }
    if (!body.success) {
      throw new ValidationError('Invalid survey response', body.error.flatten());
    }

    const result = await csat.respond(params.data.token, body.data.score, body.data.comment ?? null);
    if (result.ok) {
      return reply.send({ success: true, data: { recorded: true, score: result.score } });
    }

    const map: Record<string, { status: number; code: string; message: string }> = {
      INVALID_SCORE: { status: 422, code: 'INVALID_SCORE', message: 'Score must be between 1 and 5' },
      COMMENT_TOO_LONG: { status: 422, code: 'COMMENT_TOO_LONG', message: 'Comment is too long' },
      NOT_FOUND: { status: 404, code: 'NOT_FOUND', message: 'Survey not found' },
      EXPIRED: { status: 410, code: 'SURVEY_EXPIRED', message: 'This survey has expired' },
      ALREADY_RESPONDED: {
        status: 409,
        code: 'ALREADY_RESPONDED',
        message: 'This survey has already been answered',
      },
    };
    const entry = map[result.code] ?? map.NOT_FOUND!;
    return reply.code(entry.status).send({
      success: false,
      error: { code: entry.code, message: entry.message, requestId: request.id },
    });
  });

  // Survey state for one ticket, for the ticket screen's satisfaction panel.
  app.get(
    '/api/v1/csat/tickets/:id',
    { preHandler: requirePermission(R.READ) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
      const survey = await tickets.getCsat(tenantId, id);
      if (survey === null && (request.query as {optional?:string}).optional === 'true') {
        return reply.send({ success: true, data: null });
      }
      if (survey === null) {
        return reply.code(404).send({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Ticket not found', requestId: request.id },
        });
      }
      // A staff reader must never receive the customer response credential.
      const { id: surveyId, status, score, sentAt, respondedAt, expiresAt, createdAt } = survey;
      return reply.send({ success: true, data: { id: surveyId, status, score, sentAt, respondedAt, expiresAt, createdAt } });
    }
  );

  // The report. Volume, response rate, average, distribution, per channel and
  // per agent, over an optional date range.
  app.get(
    '/api/v1/csat/summary',
    { preHandler: requirePermission(R.READ) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const query = SummaryQuery.parse(request.query);
      const data = await csat.summary(tenantId, query);
      return reply.send({ success: true, data });
    }
  );
}
