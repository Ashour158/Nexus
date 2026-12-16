import type { CrmPrisma } from '../prisma.js';
import { canonicalFields, phoneHash } from './phone.js';

/**
 * Never guess from suffixes, encrypted SQL substrings or the first hit. Include
 * old rows until their next edit populates the blind keys. Read legacy values
 * in bounded pages and verify the decrypted number before returning an ID.
 */
export async function lookupSender(prisma: CrmPrisma, tenantId: string, phoneE164: string) {
  const hash = phoneHash(tenantId, phoneE164);
  const identity = { id: true, phone: true, country: true } as const;
  const matches: Array<{ contactId: string } | { leadId: string }> = [];
  for (const contact of [true, false]) {
    let cursor: string | undefined;
    const take = 150;
    for (;;) {
      const base = { tenantId, deletedAt: null, ...(cursor ? { id: { gt: cursor } } : {}) };
      const phones = [{ phoneHash: hash }, { phoneHash: null, phoneRaw: null, phone: { not: null } }];
      const paging = { take, orderBy: { id: 'asc' as const } };
      const rows: Array<{ id: string; phone: string | null; mobile?: string | null; country: string | null }> = contact
        ? await prisma.contact.findMany({
          ...paging, select: { ...identity, mobile: true },
          where: { ...base, isActive: true, OR: [...phones, { mobileHash: hash }, { mobileHash: null, mobile: { not: null } }] },
        })
        : await prisma.lead.findMany({
          ...paging, select: identity, where: { ...base, convertedAt: null, OR: phones },
        });
      for (const row of rows) {
        const keys = canonicalFields(tenantId, row, contact);
        if (keys.phoneE164 !== phoneE164 && keys.mobileE164 !== phoneE164) continue;
        matches.push(contact ? { contactId: row.id } : { leadId: row.id });
        if (matches.length > 1) return { outcome: 'ambiguous' };
      }
      if (rows.length < take) break;
      cursor = rows[rows.length - 1]!.id;
    }
  }
  return matches.length === 1 ? { outcome: 'found', ...matches[0] } : { outcome: 'unknown' };
}
