import type { Prisma, SalesRep } from '../../../../node_modules/.prisma/crm-client/index.js';

import type { CrmPrisma } from '../prisma.js';

import { salesCalendar } from '@nexus/service-utils';

type CapacityTx = Pick<CrmPrisma,'salesRep' | 'lead'>;

export function firstTouchMinutes(): number | null {
  const minutes = Number(process.env.CRM_FIRST_TOUCH_MINUTES);
  return Number.isInteger(minutes) && minutes > 0 && minutes <= 525600 ? minutes : null;
}

export function firstTouchDueAt(start: Date, tenantId: string): Date | null {
  const minutes = firstTouchMinutes();
  return minutes ? salesCalendar(tenantId).deadline(start, minutes) : null;
}

const active = {
  deletedAt: null,
  convertedAt: null,
  status: { in: ['NEW','ASSIGNED','WORKING','QUALIFIED'] },
} satisfies Prisma.LeadWhereInput;

// Lock in stable order before counting. Recounting rather than applying +1/-1
// keeps retries, restores and manual overrides idempotent, also on db-push DBs.
export async function syncCapacity(tx: CapacityTx, tenantId: string, ...assignments: (string | null)[]) {
  const ids = new Set(assignments.filter((id): id is string => !!id));
  for (const id of [...ids].sort()) {
    const changed = await tx.salesRep.updateMany({
      where: { id, tenantId, deletedAt: null }, data: { activeLeads: { increment: 0 } },
    });
    if (!changed.count) continue;
    const rep = await tx.salesRep.findFirstOrThrow({ where: { id, tenantId } });
    const activeLeads = await tx.lead.count({ where: { tenantId, assignedTo: id, ownerId: rep.userId, ...active } });
    if (activeLeads !== rep.activeLeads) {
      await tx.salesRep.update({ where: { id, tenantId }, data: { activeLeads } });
    }
  }
}

// A historic stale counter must not exclude the best match from selection.
// Recheck under a row lock before repairing, so a concurrent reservation wins.
export async function capacityDrift(db: CapacityTx, tenantId: string, reps: SalesRep[]) {
  if (!reps.length) return [];
  const counts = await db.lead.groupBy({
    by: ['assignedTo','ownerId'], _count: true,
    where: { tenantId, assignedTo: { in: reps.map(rep => rep.id) }, ...active },
  });
  const live = new Map(counts.map(row => [row.assignedTo + '/' + row.ownerId, row._count]));
  return reps.flatMap(rep => {
    const active = live.get(rep.id + '/' + rep.userId) ?? 0;
    return active === rep.activeLeads ? [] : [{ id: rep.id, stored: rep.activeLeads, active }];
  });
}
