/**
 * Synchronous territory-based lead router using CRM-native Territory/SalesRep
 * models.  Called inline during lead creation so the user immediately sees the
 * assigned owner.
 */

import { capacityDrift, firstTouchDueAt, syncCapacity } from './lead-capacity.js';
import type { CrmPrisma } from '../prisma.js';
import type { Lead, Territory, SalesRep } from '../../../../node_modules/.prisma/crm-client/index.js';

interface TerritoryWithReps extends Territory {
  salesReps: SalesRep[];
}

function territoryMatches(territory: TerritoryWithReps, lead: Lead): boolean {
  // Geographic criteria (all empty = no restriction)
  if (territory.countries.length > 0) {
    if (!lead.country || !territory.countries.map(c => c.toLowerCase()).includes(lead.country.toLowerCase())) {
      return false;
    }
  }
  if (territory.cities.length > 0) {
    if (!lead.city || !territory.cities.map(c => c.toLowerCase()).includes(lead.city.toLowerCase())) {
      return false;
    }
  }

  // Company criteria
  if (territory.industries.length > 0) {
    if (!lead.industry || !territory.industries.map(i => i.toLowerCase()).includes(lead.industry.toLowerCase())) {
      return false;
    }
  }
  if (territory.minCompanySize != null) {
    if (lead.employeeCount == null || lead.employeeCount < territory.minCompanySize) {
      return false;
    }
  }
  if (territory.maxCompanySize != null) {
    if (lead.employeeCount == null || lead.employeeCount > territory.maxCompanySize) {
      return false;
    }
  }
  if (territory.minRevenue != null) {
    if (lead.annualRevenue == null || Number(lead.annualRevenue) < Number(territory.minRevenue)) {
      return false;
    }
  }
  if (territory.maxRevenue != null) {
    if (lead.annualRevenue == null || Number(lead.annualRevenue) > Number(territory.maxRevenue)) {
      return false;
    }
  }

  return true;
}

async function pickSalesRep(
  prisma: CrmPrisma,
  territory: TerritoryWithReps
): Promise<SalesRep | null> {
  const activeReps = territory.salesReps.filter(r => r.isActive && r.activeLeads < r.capacity);
  if (activeReps.length === 0) return null;

  if (territory.assignmentMode === 'auto') {
    // First available rep with most remaining capacity
    return activeReps.sort((a, b) => (b.capacity - b.activeLeads) - (a.capacity - a.activeLeads))[0];
  }

  if (territory.assignmentMode === 'round_robin') {
    // Find last assigned rep for this territory via routing events
    const lastEvent = await prisma.leadRoutingEvent.findFirst({
      where: { territoryId: territory.id, tenantId: territory.tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    let startIndex = 0;
    if (lastEvent) {
      const idx = activeReps.findIndex(r => r.id === lastEvent.salesRepId);
      if (idx >= 0) startIndex = (idx + 1) % activeReps.length;
    }

    for (let i = 0; i < activeReps.length; i++) {
      const rep = activeReps[(startIndex + i) % activeReps.length];
      return rep; // first valid rep in round-robin order
    }
  }

  return null;
}

export interface TerritoryAssignmentResult {
  territoryId: string;
  salesRepId: string;
  userId: string;
  reason: string;
  updatedAt: Date;
}

/**
 * Attempts to assign a lead to the best-matching active territory.
 * Returns the assignment details or `null` if no territory matched.
 */
export async function assignLeadToTerritory(
  prisma: CrmPrisma,
  tenantId: string,
  lead: Lead
): Promise<TerritoryAssignmentResult | null> {
  const matches = (await prisma.territory.findMany({
    where: { tenantId, isActive: true, deletedAt: null },
    include: { salesReps: {
      where: { tenantId, isActive: true, deletedAt: null, user: { tenantId, isActive: true } },
      orderBy: { id: 'asc' },
    } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })).filter(t => t.assignmentMode !== 'manual' && territoryMatches(t, lead));

  const reps = matches.flatMap(t => t.salesReps);
  const drift = await capacityDrift(prisma, tenantId, reps);
  if (drift.length) {
    const refreshed = await prisma.$transaction(async tx => {
      const ids = drift.map(row => row.id);
      await syncCapacity(tx, tenantId, ...ids);
      return tx.salesRep.findMany({ where: { tenantId, id: { in: ids } } });
    });
    console.warn('[lead-routing] Reconciled capacity discrepancies', { tenantId, drift });
    const counts = new Map(refreshed.map(rep => [rep.id, rep.activeLeads]));
    for (const rep of reps) rep.activeLeads = counts.get(rep.id) ?? rep.activeLeads;
  }
  const skipped: string[] = [];
  for (const territory of matches) {
    // A competing request can take the last slot between selection and write.
    // Retry the next eligible rep without incrementing the losing counter.
    while (territory.salesReps.length) {
      const rep = await pickSalesRep(prisma, territory);
      if (!rep) break;
      const fallback = skipped.length ? ' Skipped ' + skipped.join(', ') + ' (no available capacity).' : '';
      const reason = 'Assigned by ' + territory.name + ' (' + territory.assignmentMode + ').' + fallback;
      const result = await prisma.$transaction(async tx => {
        const reserved = await tx.salesRep.updateMany({
          where: {
            id: rep.id, tenantId, territoryId: territory.id, deletedAt: null, isActive: true,
            user: { tenantId, isActive: true }, territory: { tenantId, isActive: true, deletedAt: null },
            capacity: rep.capacity, activeLeads: { lt: rep.capacity },
          },
          data: { totalLeads: { increment: 1 }, activeLeads: { increment: 1 } },
        });
        if (reserved.count !== 1) return null;
        const deadline = lead.firstTouchDueAt ?? firstTouchDueAt(lead.createdAt, tenantId);
        const updated = await tx.lead.update({
          where: { id: lead.id, tenantId, updatedAt: lead.updatedAt, assignedTo: null, deletedAt: null, convertedAt: null, status: { notIn: ['CONVERTED','UNQUALIFIED'] } },
          data: { ownerId: rep.userId, territoryId: territory.id, assignedTo: rep.id, needsAssignment: false, assignmentReason: reason, firstTouchDueAt: deadline },
          select: { updatedAt: true },
        });
        const dueAt = deadline?.toISOString() ?? null;
        await tx.leadRoutingEvent.create({
          data: {
            tenantId, leadId: lead.id, territoryId: territory.id, salesRepId: rep.id,
            priority: lead.priority ?? 'medium', reason, confidence: 1,
            alternativeRoutes: {
              dueAt,
              nextMatch: matches.find(t => t.id !== territory.id && !skipped.includes(t.name))?.name ?? null,
            },
          },
        });
        return { territoryId: territory.id, salesRepId: rep.id, userId: rep.userId, reason, updatedAt: updated.updatedAt };
      });
      if (result) return result;
      territory.salesReps = territory.salesReps.filter(r => r.id !== rep.id);
    }
    skipped.push(territory.name);
  }
  return null;
}
