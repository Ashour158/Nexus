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
  whatsapp: WhatsAppChannel,
  producer: NexusProducer | null
): Promise<void> {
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

      if (!whatsapp.isConfigured()) {
        return reply.code(503).send({
          success: false,
          error: 'WhatsApp Business API not configured',
          requiresConfig: true,
          hint: 'Set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID in comm-service environment',
        });
      }

      const result = await whatsapp.sendMessage({
        to: body.to,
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
          from: process.env.WHATSAPP_PHONE_NUMBER_ID ?? 'system',
          to: body.to,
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
                toNumber: body.to,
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
    const appSecret = process.env.WHATSAPP_APP_SECRET?.trim();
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

    const body = req.body as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            statuses?: Array<{ id: string; status: string; timestamp: string }>;
          };
        }>;
      }>;
    };

    const statuses = body.entry?.[0]?.changes?.[0]?.value?.statuses ?? [];
    for (const status of statuses) {
      // The wamid names the row; the pin admits exactly that row and nothing else.
      const row = await findWhatsAppMessageByWamid(pinPrisma, status.id);
      // Defensive: skip unknown ids rather than performing an unscoped write.
      if (!row) continue;
      await runInTenantScope({ tenantId: row.tenantId }, () =>
        prisma.whatsAppMessage.updateMany({
          where: { externalId: status.id, tenantId: row.tenantId },
          data: { status: status.status.toUpperCase() },
        })
      );
    }
    return reply.send({ success: true });
  });

  app.post(
    '/api/v1/whatsapp/send-quote/:quoteId',
    { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const { quoteId } = req.params as { quoteId: string };
      const body = req.body as {
        to: string;
        contactId?: string;
        dealId?: string;
        message?: string;
      };

      if (!whatsapp.isConfigured()) {
        return reply.code(503).send({ success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'WhatsApp not configured', requestId: req.id } });
      }

      const financeBase = process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
      const token = process.env.INTERNAL_SERVICE_TOKEN ?? '';
      const quoteRes = await fetch(`${financeBase}/api/v1/quotes/${quoteId}`, {
        headers: {
          'x-tenant-id': tenantId,
          Authorization: token ? `Bearer ${token}` : '',
        },
      });
      if (!quoteRes.ok) {
        return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Quote not found', requestId: req.id } });
      }
      const envelope = (await quoteRes.json()) as {
        success?: boolean;
        data?: { name: string; quoteNumber?: string; total?: unknown; currency?: string };
      };
      const quote = envelope.data;
      if (!quote) {
        return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Quote not found', requestId: req.id } });
      }

      const caption =
        body.message ??
        `Please find your quote ${quote.quoteNumber ?? quoteId}. Reply with any questions.`;

      /** Meta requires a publicly reachable HTTPS URL for documents; fallback to plain text when unset. */
      const docUrl =
        process.env.WHATSAPP_QUOTE_DOCUMENT_URL_TEMPLATE?.replace('{quoteId}', quoteId) ?? '';

      const result = docUrl
        ? await whatsapp.sendMessage({
            to: body.to,
            type: 'document',
            documentUrl: docUrl,
            documentName: `Quote_${quote.quoteNumber ?? quoteId}.pdf`,
            caption,
          })
        : await whatsapp.sendMessage({
            to: body.to,
            type: 'text',
            text: `${caption}\n\n${quote.name} — Total: ${String(quote.total ?? '')} ${quote.currency ?? ''}`.trim(),
          });

      await prisma.whatsAppMessage.create({
        data: {
          tenantId,
          contactId: body.contactId,
          dealId: body.dealId,
          direction: 'OUTBOUND',
          from: process.env.WHATSAPP_PHONE_NUMBER_ID ?? 'system',
          to: body.to,
          body: `[Quote sent: ${quote.name}]`,
          status: 'SENT',
          externalId: result.messageId,
        },
      });

      return reply.send({ success: true, data: { messageId: result.messageId } });
    }
  );
}
