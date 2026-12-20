import { outreachAllowed } from '../services/outbox.service.js';
import { createWhatsAppChannel } from '../channels/whatsapp.channel.js';
import { operations, destination } from '../whatsapp/operations.js';
import { routing, canSend } from '../whatsapp/business.js';
import { inbound, receive } from '../whatsapp/inbound.js';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, runInTenantScope } from '@nexus/service-utils';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CommPrisma } from '../prisma.js';
import type { WhatsAppChannel } from '../channels/whatsapp.channel.js';
import { findWhatsAppMessageByWamid } from '../lib/pinned-lookup.js';

/**
 * Meta signs every webhook body with the app secret; this is the same HMAC the
 * chatbot-service inbound webhook verifies. Length-guarded because
 * `timingSafeEqual` throws when the buffers differ in size.
 */
function verifyMetaSignature(appSecret: string, rawBody: Buffer, header: string): boolean {
  const expected = Buffer.from(createHmac('sha256', appSecret).update(rawBody).digest('hex'));
  const provided = Buffer.from(header.replace('sha256=', ''));
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(provided, expected);
}

export async function registerWhatsAppOutboundRoutes(
  app: FastifyInstance,
  prisma: CommPrisma,
  pinPrisma: CommPrisma,
  _whatsapp: WhatsAppChannel,
  producer: NexusProducer | null
): Promise<void> {
  operations(app, prisma);
  app.get('/api/v1/whatsapp/webhook/status', async (req, reply) => {
    const query = req.query as Record<string, string>;
    const token = Buffer.from(process.env.WHATSAPP_VERIFY_TOKEN ?? '');
    const provided = Buffer.from(String(query['hub.verify_token'] ?? ''));
    if (!token.length || token.length !== provided.length || !timingSafeEqual(token, provided)
        || query['hub.mode'] !== 'subscribe' || !/^\d+$/.test(query['hub.challenge'] ?? '')) {
      return reply.code(403).send({ success: false });
    }
    return reply.type('text/plain').send(query['hub.challenge']);
  });
  app.post(
    '/api/v1/whatsapp/send',
    { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const userId = jwt.sub ?? 'system';
      const body = req.body as {
        to: string;
        type: 'text' | 'template' | 'document' | 'image';
        text?: string;
        templateName?: string;
        templateLanguage?: string;
        templateComponents?: unknown[];
        documentUrl?: string;
        documentName?: string;
        imageUrl?: string;
        caption?: string;
        contactId?: string;
        dealId?: string;
        accountId?: string;
      };

      const { business, to } = destination(req, body?.to);
      if (!business?.token) return reply.code(503).send({ success: false, requiresConfig: true, error: 'Configure your WABA first' });
      if (!to || !['text', 'template', 'document', 'image'].includes(body.type)) {
        return reply.code(422).send({ success: false, error: 'Invalid WhatsApp destination or message' });
      }
      if (!await canSend(prisma, business, to, body.type, body.templateName, body.templateLanguage)) {
        return reply.code(409).send({ success: false, error: 'Check consent, session or template approval' });
      }
      if (body.contactId && !await outreachAllowed(tenantId, 'CONTACT', body.contactId, 'WHATSAPP', to)) {
        return reply.code(409).send({ success: false, error: 'CRM recipient or WhatsApp consent changed' });
      }
      const result = await createWhatsAppChannel(app.log, business).sendMessage({
        to,
        type: body.type,
        text: body.text,
        templateName: body.templateName,
        templateLanguage: body.templateLanguage,
        templateComponents: body.templateComponents,
        documentUrl: body.documentUrl,
        documentName: body.documentName,
        imageUrl: body.imageUrl,
        caption: body.caption,
      });

      const messageBody =
        body.text ??
        `[${body.type}: ${body.templateName ?? body.documentName ?? 'media'}]`;

      const saved = await prisma.whatsAppMessage.create({
        data: {
          tenantId,
          contactId: body.contactId,
          dealId: body.dealId,
          direction: 'OUTBOUND',
          from: business.phoneNumberId,
          to,
          body: messageBody,
          status: 'SENT',
          externalId: result.messageId,
          sentBy: userId,
        },
      });

      // Emit whatsapp.sent so the CRM engagement-timeline consumer projects the
      // outbound message onto the contact's journey (keyed on contactId +
      // sourceEventId). Fire-and-forget + guarded: a publish failure must never
      // fail the send. Only emit when there is a CRM anchor (contact/deal/account).
      if (producer && (body.contactId || body.dealId || body.accountId)) {
        const messageId = result.messageId ?? saved.id;
        const sourceEventId = `wa:${messageId}`;
        try {
          await producer
            .publish(TOPICS.CALLS, {
              type: 'whatsapp.sent',
              tenantId,
              payload: {
                contactId: body.contactId,
                dealId: body.dealId,
                accountId: body.accountId,
                toNumber: to,
                body: messageBody,
                messageId,
                direction: 'outbound',
                sourceEventId,
                occurredAt: saved.createdAt.toISOString(),
              },
            })
            .catch((err) => app.log.warn({ err }, 'whatsapp.sent publish failed (ignored)'));
        } catch (err) {
          app.log.warn({ err }, 'whatsapp.sent publish failed (ignored)');
        }
      }

      return reply.send({ success: true, data: { messageId: result.messageId } });
    }
  );

  app.get(
    '/api/v1/whatsapp/thread/:contactId',
    { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const { contactId } = req.params as { contactId: string };
      const messages = await prisma.whatsAppMessage.findMany({
        where: { tenantId, contactId },
        orderBy: { createdAt: 'asc' },
        take: 200,
      });
      return reply.send({ success: true, data: messages });
    }
  );

  /**
   * Meta delivery-status webhook. PUBLIC (no JWT; see isPublicRoute in
   * @nexus/service-utils).
   *
   * BEHAVIOUR CHANGE: this route accepted unauthenticated POSTs. A wamid is not a
   * secret -- it travels in payloads -- so the x-hub-signature-256 HMAC over the raw
   * body is now required, and the route refuses with 503 when WHATSAPP_APP_SECRET is
   * unset rather than accepting unverified writes.
   *
   * Tenant resolution: the wamid names exactly one row, so the row is read through a
   * read-only pin and the tenant it carries is bound for the update. Before this the
   * lookup ran with no tenant, matched nothing under row-level security, and every
   * delivery status was silently dropped.
   */
  app.post('/api/v1/whatsapp/webhook/status', async (req, reply) => {
    type Change = { value?: { metadata?: { phone_number_id?: string }; messages?: unknown[];
      statuses?: Array<{ id: string; status: string; timestamp: string }> } };
    const entries = (req.body as { entry?: Array<{ id?: string; changes?: Change[] }> })?.entry ?? [];
    const routes = routing();
    const changes = entries.flatMap(entry => (entry.changes ?? []).map(change => {
      const phone = change.value?.metadata?.phone_number_id;
      return { value: change.value, route: routes.find(b => b.phoneNumberId === phone && b.wabaId === entry.id) };
    }));
    const multi = routes.length > 0 || changes.some(c => c.value?.messages?.length);
    const first = changes[0]?.route;
    if (multi && (!first || changes.some(c => c.route?.tenantId !== first.tenantId))) {
      return reply.code(403).send({ success: false, error: 'Unrecognized or mixed WhatsApp accounts' });
    }
    const appSecret = process.env[first?.secretEnv ?? 'WHATSAPP_APP_SECRET']?.trim();
    if (!appSecret) {
      req.log.error(
        '[whatsapp-status] WHATSAPP_APP_SECRET is not set; refusing delivery-status updates. ' +
          'Set it to the Meta app secret so x-hub-signature-256 can be verified.'
      );
      return reply.code(503).send({
        success: false,
        error: {
          code: 'NOT_CONFIGURED',
          message:
            'WHATSAPP_APP_SECRET is not set: Meta delivery-status webhooks cannot be verified, so none are applied',
          requestId: req.id,
        },
      });
    }

    const signature = String(req.headers['x-hub-signature-256'] ?? '');
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    if (!rawBody || !signature || !verifyMetaSignature(appSecret, rawBody, signature)) {
      return reply.code(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Invalid webhook signature', requestId: req.id },
      });
    }

    if (first) {
      if (!first.token) return reply.code(503).send({ success: false, error: 'WABA token unavailable' });
      await runInTenantScope({ tenantId: first.tenantId }, async () => {
        const channel = createWhatsAppChannel(app.log, first);
        for (const { value } of changes) for (const msg of value?.messages ?? []) {
          await receive(prisma, first, channel, inbound.parse(msg));
        }
      });
    }
    for (const status of changes.flatMap(c => c.value?.statuses ?? [])) {
      // The wamid names the row; the pin admits exactly that row and nothing else.
      const row = await findWhatsAppMessageByWamid(pinPrisma, status.id);
      // Defensive: skip unknown ids rather than performing an unscoped write.
      if (!row || (first && first.tenantId !== row.tenantId)) continue;
      await runInTenantScope({ tenantId: row.tenantId }, () =>
        prisma.whatsAppMessage.updateMany({
          where: { externalId: status.id, tenantId: row.tenantId },
          data: { status: status.status.toUpperCase() },
        })
      );
    }
    return reply.send({ success: true });
  });
}
