import { BusinessRuleError } from '@nexus/service-utils';
import type { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';

type IssuerDb = Pick<Prisma.TransactionClient, 'legalEntity'>;
type Issuer = { id: string; legalName: string; taxRegistrationNo: string; countryCode: string };

const issuerZones: Record<string, string> = {
  SA: 'Asia/Riyadh', KW: 'Asia/Kuwait', AE: 'Asia/Dubai', EG: 'Africa/Cairo',
  QA: 'Asia/Qatar', BH: 'Asia/Bahrain', OM: 'Asia/Muscat',
};

export function issueDetails(entity: Issuer | null, timeZone?: string) {
  return {
    id: entity?.id ?? null,
    legalName: entity?.legalName ?? null,
    taxRegistrationNo: entity?.taxRegistrationNo ?? null,
    countryCode: entity?.countryCode ?? null,
    timeZone: issuerZones[entity?.countryCode ?? ''] ?? timeZone ?? 'UTC',
  };
}

export async function resolveIssuer(db: IssuerDb, tenantId: string, fields: unknown, zone?: string) {
  const id = (fields as { legalEntityId?: string } | null)?.legalEntityId;
  const entity = await db.legalEntity.findFirst({
    where: { tenantId, isActive: true, ...(typeof id === 'string' ? { id } : { isDefault: true }) },
    select: { id: true, legalName: true, taxRegistrationNo: true, countryCode: true },
  });
  if (id && !entity) throw new BusinessRuleError('The selected issuer is unavailable. Check its legal entity settings.');
  return issueDetails(entity, zone);
}

// A historical invoice without a trusted snapshot must never inherit today's seller.
export function recordedIssuer(snapshot: unknown) {
  const row = snapshot as Partial<ReturnType<typeof issueDetails>> | null;
  return {
    id: row?.id ?? null, legalName: row?.legalName ?? null,
    taxRegistrationNo: row?.taxRegistrationNo ?? null,
    countryCode: row?.countryCode ?? null, timeZone: row?.timeZone ?? 'UTC',
  };
}

export function validZone(zone: string) {
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; }
  catch { return false; }
}
