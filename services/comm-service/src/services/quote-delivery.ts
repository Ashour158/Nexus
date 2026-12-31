import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { TriggerConsumerDeps } from '../consumers/trigger.consumer.js';
import { fetchContact } from '../lib/crm-client.js';
import { serviceAuthHeaders } from '../lib/http.js';

const details = z.object({
  accountId: z.string(), contactId: z.string(), total: z.string(),
  quoteNumber: z.string(), currency: z.string().regex(/^[A-Z]{3}$/), quoteVersion: z.number().int(),
  documentId: z.string(), signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).refine(({ currency, total }) => {
  // Finance validates release and binds the exact amount to a signed package.
  // Match its document scale without rounding, or enabling a billing currency.
  if (['KWD', 'BHD', 'OMR'].includes(currency)) return /^\d+\.\d{3}$/.test(total);
  if (['JPY', 'KRW'].includes(currency)) return /^\d+$/.test(total);
  return /^\d+\.\d{2}$/.test(total);
});

const deliveryKey = (tenant: string, id: string) =>
  'quote-' + createHash('sha256').update(JSON.stringify([tenant, id])).digest('hex');
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export async function queueQuoteDelivery(deps: TriggerConsumerDeps, tenantId: string, quoteId: string,
  retry = false, event?: { documentId?: string | null; quoteVersion?: number; contactId?: string | null; quoteId?: string }) {
  const id = deliveryKey(tenantId, quoteId);
  const db = deps.prisma.commOutbox;
  const existing = await db.findFirst({ where: { tenantId, id } });
  // A delayed event or a lost acknowledgement is not evidence of a failed send.
  if (retry && existing?.status !== 'FAILED') return;
  if (existing && !retry) {
    if (existing.status === 'QUEUED') await deps.outbox.processQueue(tenantId);
    return;
  }
  let failure = 'Could not verify the sent package. Check the quote and retry.';
  let message: { to: string; subject: string; body: string; templateId?: string } | undefined;
  try {
    const base = (process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002').replace(/(\/api\/v1)?\/?$/, '');
    const res = await fetch(base + '/api/v1/internal/quote-delivery/' + encodeURIComponent(quoteId),
      { headers: serviceAuthHeaders(tenantId), signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw Error();
    const pkg = details.parse((await res.json()).data);
    if (event && (event.documentId !== pkg.documentId || event.quoteVersion !== pkg.quoteVersion || event.contactId !== pkg.contactId)) throw Error();
    failure = 'Check the selected buyer’s account and primary email, then retry.';
    const { contact } = await fetchContact(tenantId, pkg.contactId);
    if (!contact || contact.id !== pkg.contactId || contact.accountId !== pkg.accountId) throw Error();
    const to = z.string().email().parse(contact.email?.trim());
    failure = 'Check the customer website URL and quote email template, then retry.';
    const url = new URL('/api/customer/package', process.env.APP_URL);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) throw Error();
    url.search = new URLSearchParams({ tenant: tenantId, quote: quoteId, grant: pkg.signature }).toString();
    const tpl = await deps.prisma.emailTemplate.findFirst({ where: { tenantId, category: 'QUOTE', isActive: true } });
    const vars = { quoteId, quoteNumber: escape(pkg.quoteNumber), currency: pkg.currency, total: pkg.total, quoteUrl: escape(url.href) };
    const rendered = tpl && deps.templates.renderTemplate(tpl, vars, { fillMissingWith: '' });
    const summary = '<p>Quote ' + vars.quoteNumber + ' · v' + pkg.quoteVersion + ' · ' + pkg.currency + ' ' + pkg.total +
      '</p><p><a href="' + vars.quoteUrl + '">Download quote</a></p>';
    message = { to, templateId: tpl?.id, subject: rendered?.subject || 'Quote ' + pkg.quoteNumber,
      body: (rendered?.htmlBody ?? '') + summary };
  } catch { deps.log.warn({ tenantId, quoteId }, failure); }
  const values = message ? { ...message, status: 'QUEUED', errorMessage: null } :
    { to: '', body: '', status: 'FAILED', errorMessage: failure };
  if (existing) {
    await db.updateMany({ where: { id, tenantId, status: 'FAILED' }, data: values });
  } else {
    await db.upsert({ where: { id }, update: {}, create: { id, tenantId, channel: 'EMAIL', entityType: 'QUOTE', entityId: quoteId, ...values } });
  }
  if (message) await deps.outbox.processQueue(tenantId);
}

export function registerQuoteDelivery(app: FastifyInstance, deps: TriggerConsumerDeps,
  missingStatus: 'PENDING' | 'DISABLED' | 'UNAVAILABLE') {
  const path = '/api/v1/quote-delivery/:id';
  const receipt = async (tenantId: string, id: string) => {
    const row = await deps.prisma.commOutbox.findFirst({ where: { tenantId, id: deliveryKey(tenantId, id) },
      select: { status: true, to: true, sentAt: true, errorMessage: true } });
    // The worker can be disabled or fail startup while receipt reads still work.
    // Never replace an actual transport outcome with the current worker state.
    return { success: true, data: row
      ? { ...row, ...(missingStatus === 'DISABLED' && { deliveryDisabled: true }) }
      : { status: missingStatus } };
  };
  app.get(path, { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) }, async req =>
    receipt((req.user as { tenantId: string }).tenantId, z.object({ id: z.string().cuid() }).parse(req.params).id));
  app.post(path, { preHandler: requirePermission(PERMISSIONS.QUOTES.SEND) }, async req => {
    const { id } = z.object({ id: z.string().cuid() }).parse(req.params);
    const { tenantId } = req.user as { tenantId: string };
    await queueQuoteDelivery(deps, tenantId, id, true);
    return receipt(tenantId, id);
  });
}
