import { z } from 'zod';
import type { CommPrisma } from '../prisma.js';

const route = z.object({
  tenantId: z.string().min(1), wabaId: z.string().regex(/^\d+$/),
  phoneNumberId: z.string().regex(/^\d+$/), secretEnv: z.string().regex(/^WHATSAPP_[A-Z0-9_]+$/), tokenEnv: z.string().regex(/^WHATSAPP_[A-Z0-9_]+$/),
});
export type Business = z.infer<typeof route> & { token: string };

export function routing(): Business[] {
  const routes = z.array(route).parse(JSON.parse(process.env.WHATSAPP_ROUTES ?? '[]'));
  for (const key of ['phoneNumberId', 'tenantId', 'wabaId'] as const) {
    if (new Set(routes.map(r => r[key])).size !== routes.length) throw Error('Ambiguous WhatsApp routing');
  }
  return routes.map(r => ({ ...r, token: process.env[r.tokenEnv] ?? '' }));
}

export const day = 86_400_000;
export function session(consent: boolean | undefined, last: Date | undefined, now = Date.now()) {
  if (consent === undefined) return 'NoConsent';
  if (!consent) return 'OptedOut';
  return last && last.getTime() <= now && now - last.getTime() < day ? 'SessionOpen24h' : 'TemplateOnly';
}
export async function windowState(db: CommPrisma, { tenantId, phoneNumberId }: Business, recipient: string) {
  const [consent, inbound] = await Promise.all([
    db.whatsAppConsent.findFirst({
      where: { tenantId, phoneNumberId, recipient }, orderBy: [{ occurredAt: 'desc' }, { granted: 'asc' }, { createdAt: 'desc' }],
    }),
    db.whatsAppMessage.findFirst({
      where: { tenantId, from: recipient, direction: 'INBOUND', to: phoneNumberId },
      orderBy: { createdAt: 'desc' }, select: { createdAt: true },
    }),
  ]);
  return session(consent?.granted, inbound?.createdAt);
}

export async function canSend(db: CommPrisma, business: Business, recipient: string, type: string, name?: string, language = 'en_US') {
  const state = await windowState(db, business, recipient);
  if (state === 'NoConsent' || state === 'OptedOut') return false;
  if (type !== 'template') return state === 'SessionOpen24h';
  return Boolean(name && await db.whatsAppTemplate.findFirst({ where: {
    tenantId: business.tenantId, wabaId: business.wabaId, name, language, syncedAt: { gt: new Date(Date.now() - day) },
  } }));
}

// Pull every page before replacing the catalog. Never follow a provider-supplied URL with the access token.
export async function syncTemplates(db: CommPrisma, { tenantId, wabaId, token }: Business) {
  const url = new URL('https://graph.facebook.com/' + (process.env.WHATSAPP_API_VERSION ?? 'v26.0') + '/' + wabaId + '/message_templates');
  url.searchParams.set('fields', 'name,language,category,status,components');
  const syncedAt = new Date();
  const approved: {tenantId: string; wabaId: string; name: string; language: string; category: string; body: string; syncedAt: Date}[] = [];
  const seen = new Set<string>();
  for (;;) {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw Error('WhatsApp template sync failed');
    const page = z.object({
      data: z.array(z.object({ name: z.string(), language: z.string(), category: z.string(), status: z.string(), components: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]) })),
      paging: z.object({ next: z.string().optional(), cursors: z.object({ after: z.string().optional() }).optional() }).optional(),
    }).parse(await response.json());
    for (const { status, components, ...template } of page.data) {
      if (status === 'APPROVED') approved.push({ tenantId, wabaId, ...template, body: components.find(c => c.type === "BODY")?.text ?? "", syncedAt });
    }
    if (!page.paging?.next) break;
    const after = page.paging.cursors?.after;
    if (!after || seen.has(after) || seen.size > 500) throw Error('Invalid template cursor');
    seen.add(after);
    url.searchParams.set('after', after);
  }
  await db.$transaction(async tx => {
    await tx.whatsAppTemplate.deleteMany({ where: { tenantId, wabaId } });
    for (const template of approved) await tx.whatsAppTemplate.create({ data: { ...template, tenantId } });
  });
  return approved;
}
