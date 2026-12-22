import { ValidationError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';
import { resolveAssignment } from './assignment.js';

// Auth owns membership. Local user replicas may be absent or stale.
export async function leadDirectory(bearer?: string, leadsOnly = true) {
  const ids = new Set<string>();
  if (!bearer) return ids;
  const url = new URL('/api/v1/me/directory', process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000');
  if (leadsOnly) url.searchParams.set('forLead','true');
  url.searchParams.set('limit','100');
  const signal = AbortSignal.timeout(5000);
  try {
    for (let page = 1; ; page++) {
      url.searchParams.set('page', String(page));
      const response = await fetch(url, { headers: { authorization: bearer }, signal, redirect: 'error' });
      if (!response.ok) break;
      const result = await response.json() as {success:boolean;data:{data:{id:string;isActive:boolean}[]; totalPages:number}};
      if (!result.success || !Number.isInteger(result.data.totalPages)) break;
      for (const member of result.data.data) if (member.isActive) ids.add(member.id);
      if (page >= result.data.totalPages) return ids;
    }
  } catch {
    // Do not use partial pages for a rotation.
  }
  throw new ValidationError('Could not verify eligible owners. Check directory access and retry.');
}

export async function leadPool(db: CrmPrisma, tenantId: string, directory: ReadonlySet<string>, checkCapacity = true) {
  const eligible = new Set(directory);
  const reps = await db.salesRep.findMany({ where: { tenantId, deletedAt: null },
    select: { userId: true, isActive: true, activeLeads: true, capacity: true } });
  for (const rep of reps) {
    if (!rep.isActive || rep.capacity < 1 || (checkCapacity && rep.activeLeads >= rep.capacity)) eligible.delete(rep.userId);
  }
  return eligible;
}

export async function validatePool(db: CrmPrisma, tenantId: string, bearer: string | undefined, pool: string[]) {
  const eligible = await leadPool(db, tenantId, await leadDirectory(bearer), false);
  if (pool.some(id => !eligible.has(id)) || new Set(pool).size !== pool.length) {
    throw new ValidationError('Choose distinct active members with lead read and update access. Sales seats must be active with positive capacity.');
  }
}

export async function previewLeadRoute(db: CrmPrisma, tenantId: string, data: Record<string, unknown>, directory: ReadonlySet<string>) {
  return resolveAssignment(db, tenantId, 'lead', data, true, await leadPool(db, tenantId, directory));
}
