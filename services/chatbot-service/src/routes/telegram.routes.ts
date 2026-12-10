import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'crypto';
import type { NexusProducer } from '@nexus/kafka';
import type { Prisma } from '../../../../node_modules/.prisma/chatbot-client/index.js';
import { runInTenantScope } from '@nexus/service-utils';
import type { ChatbotPrisma } from '../prisma.js';
import { processMessage } from '../services/conversation.service.js';
import { sendTelegramMessage } from '../services/telegram.service.js';

interface TelegramWebhookBody {
  message?: {
    text?: string;
    chat?: { id?: number };
  };
}

export async function registerTelegramRoutes(
  app: FastifyInstance,
  prisma: ChatbotPrisma,
  producer?: NexusProducer | null
) {
  app.post('/api/v1/webhooks/telegram', async (request, reply) => {
    // 1. Verify secret token
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    const receivedSecret = String(request.headers['x-telegram-bot-api-secret-token'] ?? '');
    if (!expectedSecret || !receivedSecret) {
      return reply.code(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Webhook secret not configured' },
      });
    }
    const valid =
      expectedSecret.length === receivedSecret.length &&
      timingSafeEqual(Buffer.from(expectedSecret), Buffer.from(receivedSecret));
    if (!valid) {
      return reply.code(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Invalid webhook secret' },
      });
    }

    // 2. Resolve tenant (required — no fallback)
    const tenantId = process.env.TELEGRAM_WEBHOOK_TENANT_ID ?? '';
    if (!tenantId) {
      return reply.code(400).send({
        success: false,
        error: { code: 'BAD_REQUEST', message: 'TELEGRAM_WEBHOOK_TENANT_ID not configured' },
      });
    }

    const body = request.body as TelegramWebhookBody;
    const text = body.message?.text;
    const chatId = body.message?.chat?.id;
    if (!text || !chatId) return reply.send({ status: 'ok' });

    // 3. Bind the bot's tenant for the whole turn.
    //
    // There is no JWT on a webhook and no tenant in the payload: the tenant is the
    // one this bot is configured for, and the request was authenticated against
    // that bot's secret above. Without this binding the conversation upsert below
    // matches nothing under row-level security and the inbound message is dropped
    // silently — the customer's bot simply stops answering.
    return runInTenantScope({ tenantId }, async () => {
      const externalId = String(chatId);
      let conv = await prisma.conversation.findUnique({
        where: {
          tenantId_channel_externalId: {
            tenantId,
            channel: 'TELEGRAM',
            externalId,
          },
        },
      });
      if (!conv) {
        conv = await prisma.conversation.create({
          data: { tenantId, channel: 'TELEGRAM', externalId, state: 'IDLE' },
        });
      }

      await prisma.conversationMessage.create({
        data: { conversationId: conv.id, direction: 'INBOUND', body: text },
      });
      const result = await processMessage(conv, text, prisma, producer);
      await prisma.conversation.update({
        where: { id: conv.id },
        data: {
          state: result.newState,
          context: (result.updatedContext ??
            (conv.context as Record<string, unknown>)) as Prisma.InputJsonValue,
          lastMessageAt: new Date(),
        },
      });
      await prisma.conversationMessage.create({
        data: { conversationId: conv.id, direction: 'OUTBOUND', body: result.reply },
      });
      await sendTelegramMessage(externalId, result.reply);
      return reply.send({ status: 'ok' });
    });
  });
}
