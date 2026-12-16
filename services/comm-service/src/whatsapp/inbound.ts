import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { CommPrisma } from '../prisma.js';
import type { WhatsAppChannel } from '../channels/whatsapp.channel.js';
import { resolveInboundSender } from '../lib/crm-client.js';
import { normalizePhone } from '../lib/phone.js';
import { type Business, day, windowState } from './business.js';
import { approveCommerceQuote } from './commerce.js';

export const inbound = z.object({
  id: z.string().min(1), timestamp: z.string().regex(/^\d+$/), from: z.string().regex(/^\+?\d+$/),
  text: z.object({ body: z.string() }).optional(),
  interactive: z.object({ button_reply: z.object({ id: z.string() }).optional() }).optional(),
  button: z.object({ payload: z.string() }).optional(),
});
type Approval = NonNullable<Awaited<ReturnType<CommPrisma['whatsAppQuoteApproval']['findFirst']>>>;

function digest(secret: string, id: string, code: string) {
  return createHmac('sha256', secret).update(id + ':' + code).digest();
}

async function settle(db: CommPrisma, business: Business, channel: WhatsAppChannel, row: Approval) {
  const { id, tenantId, recipient, messageId, approvedAt } = row;
  if (!messageId || !approvedAt || row.deliveredAt) return;
  const where = { id, tenantId };
  if (await windowState(db, business, recipient) !== 'SessionOpen24h') return;
  const claim = await db.whatsAppQuoteApproval.updateMany({
    where: { ...where, tenantId, deliveredAt: null, OR: [
      { status: { in: ['VERIFIED', 'RETRY', 'CLEARED'] } },
      { status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - 120000) } },
    ] },
    data: { status: 'PROCESSING' },
  });
  if (!claim.count) return;
  try {
    const result = row.result as Awaited<ReturnType<typeof approveCommerceQuote>> | null ?? await approveCommerceQuote({
      tenantId, quoteId: row.quoteId, quoteHash: row.quoteHash, senderE164: recipient,
      messageId, approvedAt: approvedAt.toISOString(), otpVerified: true,
      provider: row.provider as 'MOYASAR' | 'TAP' | undefined ?? undefined, legalEntityId: row.legalEntityId ?? undefined,
    });
    await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { result: { ...result } } });
    if (await windowState(db, business, recipient) !== 'SessionOpen24h') {
      await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { status: 'CLEARED' } });
      return;
    }
    const text = 'Invoice ' + result.invoiceNumber + ' cleared. Pay securely at ' + result.paymentUrl;
    const documentUrl = process.env.WHATSAPP_INVOICE_DOCUMENT_URL_TEMPLATE?.replace('{invoiceId}', encodeURIComponent(result.invoiceId));
    const sent = await channel.sendMessage(documentUrl
      ? { to: recipient, type: 'document', documentUrl, caption: text, documentName: result.invoiceNumber + '.pdf' }
      : { to: recipient, type: 'text', text });
    await db.$transaction(async tx => {
      await tx.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { status: 'COMPLETED', deliveredAt: new Date() } });
      await tx.whatsAppMessage.create({ data: {
        tenantId, from: business.phoneNumberId, to: recipient, direction: 'OUTBOUND',
        body: 'Invoice ' + result.invoiceNumber + ' and payment link sent', status: 'SENT', externalId: sent.messageId,
      } });
    });
  } catch (error) {
    await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { status: 'RETRY' } });
    throw error;
  }
}

export async function receive(db: CommPrisma, business: Business, channel: WhatsAppChannel, msg: z.infer<typeof inbound>) {
  const { tenantId, phoneNumberId, secretEnv } = business;
  const recipient = normalizePhone('+' + msg.from.replace(/^\+/, ''));
  const occurredAt = new Date(Number(msg.timestamp) * 1000);
  if (!recipient || !Number.isFinite(occurredAt.getTime()) || occurredAt.getTime() > Date.now() + 60000) return;
  const key = { tenantId, phoneNumberId, recipient };
  const id = createHash('sha256').update(JSON.stringify([tenantId, phoneNumberId, msg.id])).digest('hex');
  const text = msg.text?.body.trim() ?? '';
  const button = msg.interactive?.button_reply?.id ?? msg.button?.payload ?? '';
  const vote = /^(approve|changes):([a-zA-Z0-9_-]+)$/.exec(button);
  const code = /^(\d{6})$/.exec(text);
  const opt = /^(START|SUBSCRIBE)$/i.test(text);
  const stop = /^(STOP|UNSUBSCRIBE|CANCEL|OPT OUT|QUIT)$/i.test(text);
  const sender = await resolveInboundSender(tenantId, recipient, 'WHATSAPP').catch(() => undefined);
  const fresh = await db.$transaction(async tx => {
    const inserted = await tx.whatsAppMessage.createMany({ data: [{
      tenantId, id, contactId: sender?.contactId, from: recipient, to: phoneNumberId,
      direction: 'INBOUND', body: code ? '[verification code]' : text || button || '[media]',
      externalId: msg.id, status: 'RECEIVED', createdAt: occurredAt,
    }], skipDuplicates: true });
    if (!inserted.count) return false;
    if (opt || stop) await tx.whatsAppConsent.create({ data: {
      ...key, granted: opt, evidence: msg.id, actor: recipient, occurredAt,
    } });
    if (stop) await tx.whatsAppQuoteApproval.updateMany({
      where: { ...key, tenantId, status: { in: ['OFFERED', 'CHALLENGE'] } }, data: { status: 'CANCELLED', otpHash: null },
    });
    return true;
  });
  if (!fresh) {
    const retry = await db.whatsAppQuoteApproval.findFirst({ where: { ...key, messageId: msg.id } });
    if (retry) await settle(db, business, channel, retry);
    return;
  }
  if (opt || stop || (!code && !vote) || Date.now() - occurredAt.getTime() >= day ||
      await windowState(db, business, recipient) !== 'SessionOpen24h') return;
  const now = new Date();
  if (vote) {
    const where = { ...key, id: vote[2], status: 'OFFERED', expiresAt: { gt: now } };
    if (vote[1] === 'changes') {
      await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { status: 'CHANGES_REQUESTED' } });
      return;
    }
    const otp = String(randomInt(100000, 1000000));
    const claimed = await db.$transaction(async tx => {
      const result = await tx.whatsAppQuoteApproval.updateMany({
        where: { ...where, tenantId }, data: { status: 'CHALLENGE', otpHash: digest(process.env[secretEnv]!, vote[2]!, otp).toString('hex'),
          otpExpiresAt: new Date(Date.now() + 300000) },
      });
      if (result.count) await tx.whatsAppQuoteApproval.updateMany({
        where: { ...key, tenantId, status: 'CHALLENGE', id: { not: vote[2] } },
        data: { status: 'SUPERSEDED', otpHash: null },
      });
      return result.count;
    });
    if (claimed) await channel.sendMessage({ to: recipient, type: 'text', text: 'Reply with ' + otp + ' within five minutes to confirm this quote.' });
    return;
  }
  const eligible = { ...key, status: 'CHALLENGE', expiresAt: { gt: now }, otpExpiresAt: { gt: now }, attempts: { lt: 5 } };
  const challenge = await db.whatsAppQuoteApproval.findFirst({ where: eligible, orderBy: { updatedAt: 'desc' } });
  if (!challenge?.otpHash) return;
  const where = { ...eligible, id: challenge.id, otpHash: challenge.otpHash };
  if (!timingSafeEqual(digest(process.env[secretEnv]!, challenge.id, text), Buffer.from(challenge.otpHash, 'hex'))) {
    await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { attempts: { increment: 1 } } });
    return;
  }
  const decision = { status: 'VERIFIED', otpHash: null, approvedAt: now, messageId: msg.id };
  const verified = await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: decision });
  if (verified.count) await settle(db, business, channel, { ...challenge, ...decision });
}
