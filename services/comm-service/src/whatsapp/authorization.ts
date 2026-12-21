import { resolveInboundSender } from '../lib/crm-client.js';
import type { CommPrisma } from '../prisma.js';
import { outreachAllowed } from '../services/outbox.service.js';
import { canSend, type Business } from './business.js';

export async function authorizeWhatsApp(db: CommPrisma, business: Business, to: string, actor: string,
  body: { type: string; templateName?: string; templateLanguage?: string; contactId?: string; leadId?: string }) {
  const { tenantId, phoneNumberId } = business;
  let reason = 'Session, template or channel consent denied';
  if (await canSend(db, business, to, body.type, body.templateName, body.templateLanguage)) {
    let { contactId, leadId } = body;
    if (!contactId && !leadId) {
      const recipient = await resolveInboundSender(tenantId, to, 'WHATSAPP').catch(() => null);
      if (recipient?.outcome === 'found') ({ contactId, leadId } = recipient);
    }
    if (Boolean(contactId) !== Boolean(leadId)) {
      const eligible = await outreachAllowed(tenantId, contactId ? 'CONTACT' : 'LEAD', contactId || leadId!,
        'WHATSAPP', to).catch(() => null);
      if (eligible === true) return true;
      reason = eligible === false ? 'Recipient or CRM consent changed' : 'CRM verification unavailable';
    } else reason = 'Missing or ambiguous recipient';
  }
  await db.whatsAppMessage.create({ data: {
    tenantId, sentBy: actor, to, from: phoneNumberId, contactId: body.contactId,
    status: 'SUPPRESSED', direction: 'OUTBOUND', body: reason,
  } });
  return false;
}
