import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { PaginationSchema } from '@nexus/validation';
import { z } from 'zod';
import type { createOutboxService } from '../services/outbox.service.js';

const ListOutboxQuery = PaginationSchema.extend({
  campaignOnly: z.literal('true').optional(),
  status: z.string().optional(),
  channel: z.string().optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
});

const SendEmailSchema = z.object({
  channel: z.literal('EMAIL'),
  to: z.string().email(),
  subject: z.string().min(1),
  htmlBody: z.string().min(1),
  textBody: z.string().optional(),
  templateId: z.string().optional(),
  /** Optional: send through this user MailAccount instead of system SMTP. */
  mailAccountId: z.string().optional(),
  entityType: z.string().optional(),
  entityId: z.string().optional(),
});

const SendSmsSchema = z.object({
  channel: z.literal('SMS'),
  to: z.string().min(3),
  body: z.string().min(1).max(1600),
  templateId: z.string().optional(),
  entityType: z.string().optional(),
  entityId: z.string().optional(),
});

const SendSchema = z.discriminatedUnion('channel', [SendEmailSchema, SendSmsSchema]).refine(
  row => Boolean(row.entityType) === Boolean(row.entityId) &&
    (!row.entityType || ['CONTACT', 'LEAD', 'DEAL', 'ACCOUNT'].includes(row.entityType.toUpperCase())),
  'Specify both a supported CRM record type and ID, or neither.'
);

export async function registerOutboxRoutes(
  app: FastifyInstance,
  outbox: ReturnType<typeof createOutboxService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/outbox/:id/retry', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { id } = z.object({ id: z.string().min(1).max(150) }).parse(request.params);
        const result = await outbox.retryHeld((request.user as JwtPayload).tenantId, id, (request.user as JwtPayload).sub);
        return reply.code(result.count ? 202 : 409).send({ success: !!result.count });
      });
      r.post('/outbox/campaign/:id/retry', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { id } = z.object({ id: z.string().regex(/^campaign-[a-f0-9]{64}$/) }).parse(request.params);
        const result = await outbox.retryHeld((request.user as JwtPayload).tenantId, id, (request.user as JwtPayload).sub);
        return reply.code(result.count ? 202 : 409).send({ success: !!result.count });
      });

      r.get(
        '/outbox',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const parsed = ListOutboxQuery.safeParse(request.query);
          if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const { page, limit, status, channel, dateFrom, dateTo } = parsed.data;
          const result = await outbox.listOutbox(
            jwt.tenantId,
            { status, channel, dateFrom, dateTo, campaignOnly: parsed.data.campaignOnly === 'true' },
            { page, limit }
          );
          // The outbox has no live CRM field policy. Old deal mail includes historical amounts.
          const data = result.data.map(row => row.entityType?.toUpperCase() === 'DEAL'
            ? {...row, subject:'Deal notification', body:'Open the deal for current details.'} : row);
          return reply.send({ success: true, data: {...result,data} });
        }
      );

      r.post(
        '/outbox/send',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const parsed = SendSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const body = parsed.data;
          if (body.channel === 'EMAIL') {
            const row = await outbox.queueEmail(jwt.tenantId, {
              to: body.to,
              subject: body.subject,
              htmlBody: body.htmlBody,
              textBody: body.textBody,
              templateId: body.templateId,
              mailAccountId: body.mailAccountId,
              entityType: body.entityType,
              entityId: body.entityId,
            });
            return reply.code(201).send({ success: true, data: row });
          }
          const row = await outbox.queueSms(jwt.tenantId, {
            to: body.to,
            body: body.body,
            templateId: body.templateId,
            entityType: body.entityType,
            entityId: body.entityId,
          });
          return reply.code(201).send({ success: true, data: row });
        }
      );

      r.post(
        '/outbox/process-queue',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const result = await outbox.processQueue(jwt.tenantId);
          return reply.send({ success: true, data: result });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
