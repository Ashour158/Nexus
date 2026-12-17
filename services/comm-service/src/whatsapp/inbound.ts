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

type Recipient = Pick<Approval, 'tenantId' | 'phoneNumberId' | 'recipient'>;

// The outbound record is the delivery receipt. Keep codes out of the message
// log and rotate the hash atomically whenever an interrupted send is reclaimed.
export async function deliverChallenge(
  db: CommPrisma, key: Recipient, channel: WhatsAppChannel, approvalId: string,
  secret: string, inboundId: string, resend: boolean, now: Date,
) {
  const { tenantId, phoneNumberId, recipient } = key;
  const id = createHash('sha256').update(JSON.stringify(['challenge', tenantId, approvalId, resend])).digest('hex');
  const otp = String(randomInt(100000, 1000000));
  const otpHash = digest(secret, approvalId, otp).toString('hex');
  const eligible = { ...key, id: approvalId, expiresAt: { gt: now }, attempts: { lt: 5 } };
  const claimed = await db.$transaction(async tx => {
    const approval = await tx.whatsAppQuoteApproval.findFirst({ where: eligible });
    if (!approval || (approval.status !== 'CHALLENGE' && (resend || approval.status !== 'OFFERED'))) return false;
    const receipt = await tx.whatsAppMessage.findFirst({ where: { id, tenantId } });
    if (receipt) {
      // A different inbound message cannot replay an already consumed resend.
      if (receipt.sentBy !== inboundId || !['FAILED', 'SENDING'].includes(receipt.status)) return false;
      // Do not acknowledge a replay while the previous worker still owns a
      // pending send. A later webhook retry can reclaim it after the lease.
      if (receipt.status === 'SENDING' && now.getTime() - approval.updatedAt.getTime() < 60_000) {
        throw new Error('Challenge delivery still pending');
      }
      if (!resend) {
        const replacement = createHash('sha256').update(JSON.stringify(['challenge', tenantId, approvalId, true])).digest('hex');
        if (await tx.whatsAppMessage.findFirst({ where: { id: replacement, tenantId } })) return false;
      }
    } else if (!resend && approval.status !== 'OFFERED') return false;
    if (approval.otpHash === otpHash) throw new Error('Retry challenge rotation');
    const claim = await tx.whatsAppQuoteApproval.updateMany({
      where: { ...eligible, tenantId, status: approval.status, otpHash: approval.otpHash },
      data: { status: 'CHALLENGE', otpHash, otpExpiresAt: new Date(now.getTime() + 300000) },
    });
    if (!claim.count) return false;
    if (receipt) await tx.whatsAppMessage.updateMany({ where: { id, tenantId }, data: { status: 'SENDING' } });
    else await tx.whatsAppMessage.create({ data: {
      id, tenantId, from: phoneNumberId, to: recipient, direction: 'OUTBOUND', status: 'SENDING',
      sentBy: inboundId, body: resend ? '[replacement verification code]' : '[verification code]',
    } });
    if (!resend && !receipt) await tx.whatsAppQuoteApproval.updateMany({
      where: { ...key, tenantId, status: 'CHALLENGE', id: { not: approvalId } },
      data: { status: 'SUPERSEDED', otpHash: null },
    });
    return true;
  });
  if (!claimed) return;
  try {
    const sent = await channel.sendMessage({ to: recipient, type: 'text',
      text: 'Reply with ' + otp + ' within five minutes to confirm this quote.' + (resend ? '' : ' Reply RESEND for one replacement code.') });
    await db.whatsAppMessage.updateMany({ where: { id, tenantId, status: 'SENDING' }, data: { status: 'SENT', externalId: sent.messageId } });
  } catch (error) {
    await db.whatsAppMessage.updateMany({ where: { id, tenantId, status: 'SENDING' }, data: { status: 'FAILED' } });
    throw error;
  }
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
  const resend = /^RESEND$/i.test(text);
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
  if (!fresh && !resend && vote?.[1] !== 'approve') {
    const retry = await db.whatsAppQuoteApproval.findFirst({ where: { ...key, messageId: msg.id } });
    if (retry) await settle(db, business, channel, retry);
    return;
  }
  if (opt || stop || (!code && !vote && !resend) || Date.now() - occurredAt.getTime() >= day ||
      await windowState(db, business, recipient) !== 'SessionOpen24h') return;
  const now = new Date();
  if (resend) {
    const current = await db.whatsAppQuoteApproval.findFirst({
      where: { ...key, status: 'CHALLENGE', expiresAt: { gt: now } }, orderBy: { updatedAt: 'desc' },
    });
    if (current) await deliverChallenge(db, key, channel, current.id, process.env[secretEnv]!, msg.id, true, now);
    return;
  }
  if (vote) {
    const where = { ...key, id: vote[2], status: 'OFFERED', expiresAt: { gt: now } };
    if (vote[1] === 'changes') {
      await db.whatsAppQuoteApproval.updateMany({ where: { ...where, tenantId }, data: { status: 'CHANGES_REQUESTED' } });
      return;
    }
    await deliverChallenge(db, key, channel, vote[2]!, process.env[secretEnv]!, msg.id, false, now);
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
