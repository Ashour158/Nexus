import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { createWhatsAppChannel } from '../channels/whatsapp.channel.js';
import { normalizePhone, phoneCountry } from '../lib/phone.js';
import type { CommPrisma } from '../prisma.js';
import { canSend, day, routing, syncTemplates, windowState } from './business.js';
import { authorizeWhatsApp } from './authorization.js';
import { snapshotCommerceQuote } from './commerce.js';

const recipient = z.object({ to: z.string().min(1).max(128) });
const consent = recipient.extend({ granted: z.boolean(), evidence: z.string().trim().min(3).max(500) });
const offer = recipient.extend({
  provider: z.enum(['MOYASAR', 'TAP']).optional(), legalEntityId: z.string().min(1).optional(),
  templateName: z.string().min(1).optional(), templateLanguage: z.string().default('en_US'),
});
export function destination(req: FastifyRequest, raw: unknown) {
  const { tenantId, sub } = (req as unknown as { user: JwtPayload }).user;
  const business = routing().find(b => b.tenantId === tenantId);
  const to = typeof raw === 'string' ? normalizePhone(raw, phoneCountry(tenantId)) : null;
  return { business, tenantId, sub, to };
}

export function operations(app: FastifyInstance, db: CommPrisma) {
  const read = { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) };
  const write = { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) };
  app.get('/api/v1/whatsapp/window', read, async (req, reply) => {
    const { business, to } = destination(req, recipient.parse(req.query).to);
    if (!to || !business) return reply.code(422).send({ success: false, error: 'Invalid destination or missing WABA' });
    return { success: true, data: { state: await windowState(db, business, to) } };
  });
  app.post('/api/v1/whatsapp/consent', write, async (req, reply) => {
    const { to: raw, granted, evidence } = consent.parse(req.body);
    const { business, to, tenantId, sub } = destination(req, raw);
    if (!to || !business) return reply.code(422).send({ success: false, error: 'Invalid destination or missing WABA' });
    const key = { tenantId, recipient: to, phoneNumberId: business.phoneNumberId };
    await db.$transaction(async tx => {
      await tx.whatsAppConsent.create({ data: { ...key, actor: sub, granted, evidence, occurredAt: new Date() } });
      if (!granted) await tx.whatsAppQuoteApproval.updateMany({
        where: { ...key, status: { in: ['OFFERED', 'CHALLENGE'] } }, data: { status: 'CANCELLED', otpHash: null },
      });
    });
    return { success: true, data: { granted } };
  });
  app.get('/api/v1/whatsapp/templates', read, async req => {
    const { tenantId, business } = destination(req, null);
    return { success: true, data: !business ? [] : await db.whatsAppTemplate.findMany({
      where: { tenantId, wabaId: business.wabaId, syncedAt: { gt: new Date(Date.now() - day) } },
      orderBy: [{ name: 'asc' }, { language: 'asc' }],
    }) };
  });
  app.post('/api/v1/whatsapp/templates/sync', write, async (req, reply) => {
    const { business } = destination(req, null);
    if (!business?.token) return reply.code(503).send({ success: false, error: 'Configure your WABA first' });
    return { success: true, data: await syncTemplates(db, business) };
  });
  app.post('/api/v1/whatsapp/send-quote/:quoteId', { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) }, async (req, reply) => {
    const { to: raw, provider, legalEntityId, templateName, templateLanguage } = offer.parse(req.body);
    const { business, tenantId, sub, to } = destination(req, raw);
    if (!business?.token || !process.env[business.secretEnv]) return reply.code(503).send({ success: false, error: 'Configure your WABA first' });
    if (!to || !await canSend(db, business, to, templateName ? 'template' : 'interactive', templateName, templateLanguage)) {
      return reply.code(409).send({ success: false, error: 'Check consent, session or template approval' });
    }
    const { quoteId } = req.params as { quoteId: string };
    const quote = await snapshotCommerceQuote(tenantId, quoteId);
    if (quote.recipientPhone !== to) return reply.code(403).send({ success: false, error: 'Recipient does not match the buyer' });
    if (!await authorizeWhatsApp(db, business, to, sub, {
      contactId: quote.contactId, type: templateName ? 'template' : 'interactive', templateName, templateLanguage,
    })) return reply.code(409).send({ success: false, error: 'Buyer consent changed or unavailable' });
    const channel = createWhatsAppChannel(app.log, business);
    const row = await db.whatsAppQuoteApproval.create({ data: {
      tenantId, phoneNumberId: business.phoneNumberId, recipient: to, requestedBy: sub, provider, legalEntityId,
      quoteId, quoteHash: quote.quoteHash, expiresAt: new Date(Date.now() + day),
    } });
    const buttons = [{ id: 'approve:' + row.id, title: 'Approve quote' }, { id: 'changes:' + row.id, title: 'Request changes' }];
    const text = 'Quote ' + quote.quoteNumber + ' · ' + quote.total + ' ' + quote.currency;
    const documentUrl = process.env.WHATSAPP_QUOTE_DOCUMENT_URL_TEMPLATE?.replace('{quoteId}', encodeURIComponent(quoteId));
    if (documentUrl && !templateName) await channel.sendMessage({ to, type: 'document', documentUrl, documentName: quote.quoteNumber + '.pdf' });
    const sent = await channel.sendMessage(templateName ? {
      to, type: 'template', templateName, templateLanguage, templateComponents: [
        ...(documentUrl ? [{ type: 'header', parameters: [{ type: 'document', document: { link: documentUrl } }] }] : []),
        { type: 'body', parameters: [quote.quoteNumber, quote.total, quote.currency].map(value => ({ type: 'text', text: value })) },
        ...buttons.map(({ id }, index) => ({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload: id }] })),
      ],
    } : { to, type: 'interactive', buttons, text });
    await db.whatsAppMessage.create({ data: {
      tenantId, direction: 'OUTBOUND', from: business.phoneNumberId, to, contactId: quote.contactId,
      body: text, externalId: sent.messageId, status: 'SENT', sentBy: sub,
    } });
    return { success: true, data: { ...sent, approvalId: row.id } };
  });
}
