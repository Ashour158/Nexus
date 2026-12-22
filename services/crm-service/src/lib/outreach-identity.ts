import type { CrmPrisma } from '../prisma.js';
import { outreachPreferences } from './contact-preferences.js';

export const evidence = {
  channel: true, status: true, grantedAt: true, withdrawnAt: true, expiresAt: true, source: true,
} as const;

type Decision = {
  status: string;
  channel: string;
  source?: string | null;
  grantedAt?: Date | null;
  withdrawnAt: Date | null;
  expiresAt: Date | null;
};

export function emailKey(email?: string | null) {
  return email?.trim().toLowerCase() || '';
}

// Lead.email is randomized ciphertext at rest. Match after the CRM client
// decrypts, never via plaintext SQL. Include archived and converted opt-outs.
export async function suppressedLeads(db: Pick<CrmPrisma,'lead'>, tenantId: string, addresses: string[]) {
  const wanted = new Set(addresses.filter(Boolean));
  const matched = new Set<string>();
  if (!wanted.size) return matched;
  let after: string | undefined;
  for (;;) {
    const rows: { id: string; email: string | null }[] = await db.lead.findMany({
      where: {
        tenantId, doNotContact: true, email: { not: null },
        deletedAt: {}, ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' }, take: 500, select: { id: true, email: true },
    });
    for (const row of rows) {
      const key = emailKey(row.email);
      if (wanted.has(key)) matched.add(key);
    }
    if (matched.size === wanted.size || rows.length < 500) return matched;
    after = rows[rows.length - 1]!.id;
  }
}

export function contactDecision(contact: {
  doNotEmail?: boolean; doNotCall?: boolean; consents?: Decision[];
}, suppressed: boolean, now = Date.now()) {
  const preferences = outreachPreferences(contact, now);
  // Historical checkbox values (even timestamped ones) are not evidence.
  const verified = !suppressed && !!contact.consents?.some(c =>
    (c.channel === 'MARKETING' || c.channel === 'EMAIL') &&
    c.status === 'GRANTED' && !!c.source?.trim() && !!c.grantedAt && !c.withdrawnAt &&
    (!c.expiresAt || c.expiresAt.getTime() > now));
  return {
    gdprConsent: verified && !preferences.doNotEmail,
    doNotEmail: suppressed || preferences.doNotEmail || !verified,
    doNotCall: suppressed || preferences.doNotCall,
    doNotSms: suppressed || preferences.doNotSms,
    doNotWhatsApp: suppressed || preferences.doNotWhatsApp,
  };
}

export function grant(tenantId: string, source: string, grantedAt = new Date()) {
  return { tenantId, source, grantedAt, status: 'GRANTED', channel: 'MARKETING' };
}
