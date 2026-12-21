import { callInternalService } from '@nexus/service-utils';
import { microsoftConfig } from '../providers/outlook.provider.js';
import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, selfOnly, tenantOf } from './types.js';
import { normalizeMessageId } from '../providers/mail.provider.js';
import { upsertThread } from '../services/threading.service.js';
import { publishEmailStored } from '../services/comm-events.service.js';
import { getTemplate, renderTemplate } from '../services/template.service.js';

export interface SendBody {
  userId?: string;
  to: string;
  subject?: string;
  body?: string;
  templateId?: string;
  variables?: Record<string, string>;
  /** Reply into an existing thread (our thread row id). */
  threadId?: string;
  /** Reply to a specific stored message id. */
  replyToMessageId?: string;
  dealId?: string | null;
  contactId?: string | null;
  leadId?: string | null;
  cadenceExecutionId?: string;
}

/**
 * Send a message, replying into the right thread.
 *
 * The reply's threading headers come from the stored conversation, not from the
 * provider: In-Reply-To is the parent's Message-ID and References is the chain
 * we already have plus that parent. The stored row keeps the parent's thread id
 * even when the provider reports a new one, so a reply never starts a second
 * thread in our data.
 */
export async function sendEmail(deps: ServiceDeps, tenantId: string, input: SendBody) {
  const { prisma } = deps;
  const userId = input.userId;
  if (!userId) return { error: { status: 400, code: 'VALIDATION_ERROR', message: 'userId is required.' } };
  const conn = await prisma.emailConnection.findUnique({ where: { userId } });
  if (!conn) return { error: { status: 404, code: 'NOT_CONNECTED', message: 'No email connection found. Connect Gmail or Outlook first.' } };

  if (conn.provider === 'outlook' && !microsoftConfig()) {
    return { error: { status: 503, code: 'NOT_CONFIGURED', message: 'Outlook is not configured.' } };
  }

  let subject = input.subject ?? '';
  let body = input.body ?? '';

  if (input.templateId) {
    const template = await getTemplate(prisma, { tenantId, id: input.templateId });
    if (!template) return { error: { status: 404, code: 'TEMPLATE_NOT_FOUND', message: 'Email template not found.' } };
    const rendered = renderTemplate(template, input.variables ?? {});
    if (rendered.missing.length) {
      return {
        error: {
          status: 422,
          code: 'TEMPLATE_VARIABLES_MISSING',
          message: `Missing template variables: ${rendered.missing.join(', ')}.`,
        },
      };
    }
    subject = subject || rendered.subject;
    body = rendered.body;
  }

  if (!input.to || !subject || !body) {
    return { error: { status: 400, code: 'VALIDATION_ERROR', message: 'to, subject, and body (or a template) are required.' } };
  }

  // Work out the reply context from stored messages.
  let parent: any = null;
  let threadRow: any = null;
  if (input.replyToMessageId) {
    parent = await prisma.emailMessage.findFirst({ where: { tenantId, userId, id: input.replyToMessageId } });
  }
  if (input.threadId) {
    threadRow = await prisma.emailThread.findFirst({ where: { tenantId, userId, id: input.threadId } });
    if (!threadRow) return { error: { status: 404, code: 'THREAD_NOT_FOUND', message: 'Reopen the original thread and try again.' } };
    if (!parent) {
      const inThread = await prisma.emailMessage.findMany({
        where: { tenantId, userId, threadId: threadRow.providerThreadId },
        orderBy: { sentAt: 'asc' },
      });
      parent = inThread[inThread.length - 1] ?? null;
    }
  } else if (parent?.threadId) {
    threadRow = await prisma.emailThread.findFirst({ where: { tenantId, providerThreadId: parent.threadId } });
  }

  const inReplyTo = parent ? normalizeMessageId(parent.rfcMessageId) ?? null : null;
  const priorRefs = parent?.inReplyTo ? parent.inReplyTo : null;
  const references = inReplyTo ? [priorRefs, `<${inReplyTo}>`].filter(Boolean).join(' ') : null;

  const provider = deps.mailProviderFor(conn as any);
  const contactId = input.contactId ?? parent?.contactId;
  const recipientId = contactId || input.leadId;
  if (recipientId && provider.name !== 'stub') {
    const result = await callInternalService<{ data: { doNotEmail: boolean; email?: string } }>({
      service: 'crm-service', tenantId, baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
      path: '/api/v1/internal/reporting/recipient/' + (contactId ? 'CONTACT' : 'LEAD') + '/' + encodeURIComponent(recipientId),
    }).catch(() => null);
    if (result?.data?.doNotEmail !== false || result.data.email?.trim().toLowerCase() !== input.to.trim().toLowerCase()) {
      return { error: { status: 409, code: 'RECIPIENT_BLOCKED', message: 'Check recipient details and consent before sending.' } };
    }
  }
  const sent = await provider.sendMessage({
    from: conn.email,
    to: input.to,
    subject,
    body,
    inReplyTo,
    references,
    parentExternalId: parent?.provider === conn.provider ? parent.messageId : undefined,
    providerThreadId: parent?.threadId ?? threadRow?.providerThreadId ?? null,
  });

  const threadId = parent?.threadId ?? threadRow?.providerThreadId ?? sent.providerThreadId;
  const stored = await prisma.emailMessage.create({
    data: {
      tenantId,
      userId,
      provider: conn.provider,
      messageId: sent.externalId,
      threadId,
      subject,
      from: conn.email,
      to: input.to,
      snippet: body.slice(0, 100),
      body,
      isRead: true,
      isInbound: false,
      sentAt: new Date(),
      rfcMessageId: sent.rfcMessageId,
      inReplyTo,
      dealId: input.dealId ?? parent?.dealId ?? null,
      contactId: input.contactId ?? parent?.contactId ?? null,
    },
  });

  // An outbound message we sent ourselves belongs on the CRM timeline too.
  await publishEmailStored(deps.producer, deps.log, {
    tenantId,
    messageId: stored.id,
    threadId,
    isInbound: false,
    subject,
    from: conn.email,
    to: input.to,
    contactId: stored.contactId, leadId: input.leadId, cadenceExecutionId: input.cadenceExecutionId,
    ownerId: userId, rfcMessageId: sent.rfcMessageId,
    dealId: stored.dealId,
    correlated: Boolean(inReplyTo),
    occurredAt: stored.sentAt,
  });

  const thread = await upsertThread(prisma, {
    tenantId,
    userId,
    provider: conn.provider,
    threadId,
    subject,
    snippet: body.slice(0, 100),
    lastMessageAt: new Date(),
    contactId: stored.contactId,
    dealId: stored.dealId,
  });

  return { data: { messageId: sent.externalId, rfcMessageId: sent.rfcMessageId, threadId, threadRowId: thread.id, storedMessageId: stored.id } };
}

export function registerSendRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const handler = async (req: any, reply: any, override?: Partial<SendBody>) => {
    const tenantId = tenantOf(req);
    const userId = selfOnly(req, reply, override?.userId ?? req.body?.userId);
    if (!userId) return reply;
    const result: any = await sendEmail(deps, tenantId, { ...(req.body ?? {}), userId });
    if (result.error) return fail(reply, result.error.status, result.error.code, result.error.message);
    return { success: true, data: result.data };
  };

  app.post('/messages/send', (req, reply) => handler(req, reply));

  // Legacy path the web app uses: the mailbox owner is in the path.
  app.post('/send/:userId', (req, reply) => handler(req, reply, { userId: (req.params as any).userId }));
}
