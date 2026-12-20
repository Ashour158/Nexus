import type { CrmPrisma } from '../prisma.js';
import type { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';

interface Preference {
  channel: string;
  status: string;
  withdrawnAt: Date | null;
  expiresAt: Date | null;
}
interface Party {
  doNotEmail?: boolean;
  doNotCall?: boolean;
  consents?: Preference[];
}

function blocked(consent: Preference, now: number) {
  return consent.status !== 'GRANTED' || consent.withdrawnAt != null ||
    (consent.expiresAt != null && consent.expiresAt.getTime() <= now);
}

export function outreachPreferences(party: Party, now = Date.now()) {
  const denied = new Set(party.consents?.filter(c => blocked(c, now)).map(c => c.channel));
  const all = denied.has('MARKETING');
  return {
    doNotEmail: Boolean(party.doNotEmail || all || denied.has('EMAIL')),
    doNotCall: Boolean(party.doNotCall || all || denied.has('PHONE')),
    doNotSms: all || denied.has('SMS'),
    doNotWhatsApp: all || denied.has('WHATSAPP'),
  };
}

// Never transfer a grant to another identity. Preserve the original evidence on
// the archived record and record restrictive decisions on the survivor.
export async function retainRestrictions(
  tx: Pick<CrmPrisma, 'consentRecord'>, tenantId: string, master: string,
  parties: Party[], data: Prisma.ContactUpdateInput, recordedBy?: string,
) {
  if (parties.some(p => p.doNotEmail)) data.doNotEmail = true;
  if (parties.some(p => p.doNotCall)) data.doNotCall = true;
  const now = new Date();
  const channels = new Set(parties.flatMap(p => p.consents ?? [])
    .filter(c => blocked(c, now.getTime())).map(c => c.channel));
  for (const channel of channels) {
    const key = { tenantId, contactId: master, channel };
    const change = { status: 'WITHDRAWN', withdrawnAt: now, source: 'MERGE', recordedBy };
    await tx.consentRecord.upsert({
      where: { tenantId_contactId_channel: key },
      create: { ...key, ...change }, update: change,
    });
  }
}
