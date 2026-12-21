import type { JwtPayload } from '@nexus/shared-types';
import type { CrmPrisma } from '../prisma.js';
import { resolveSubordinateIds } from './access-context.js';
import { filterReadableRecords } from './sharing.js';

// Duplicate cards omit ownership and criteria fields. Apply the same sharing
// decision as a list against complete active rows, then return only the cards.
export async function readableDuplicates<T extends { id: string }>(
  prisma: CrmPrisma, jwt: JwtPayload, module: 'contact' | 'lead' | 'account',
  candidates: T[], authorization?: string
): Promise<T[]> {
  if (!candidates.length) return [];
  const where = { tenantId: jwt.tenantId, deletedAt: null, id: { in: candidates.map(row => row.id) } };
  const rows = module === 'contact' ? await prisma.contact.findMany({ where })
    : module === 'lead' ? await prisma.lead.findMany({ where })
      : await prisma.account.findMany({ where });
  const readable = await filterReadableRecords(
    prisma, jwt.tenantId, jwt, module, rows as unknown as Record<string, unknown>[],
    await resolveSubordinateIds(jwt, authorization)
  );
  const ids = new Set(readable.map(row => row.id));
  return candidates.filter(row => ids.has(row.id));
}
