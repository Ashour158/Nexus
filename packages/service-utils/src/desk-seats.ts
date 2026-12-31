import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

interface Policy {
  side: string;
  tenantId: string;
  entitled: boolean;
  seats: number;
  activeActors: string[];
  terms: string;
  validUntil: string;
  origin: string;
}
interface Route {
  pairId: string;
  crmTenantId: string;
  deskTenantId: string;
  enabled: boolean;
  epoch: number;
}
interface Grant {
  pairId: string;
  epoch: number;
  crmTenantId: string;
  deskTenantId: string;
  rosterDigest?: string;
}
type Actors = { crmActors: string[]; deskActors?: string[] };

// Read a local, protected, atomically replaced snapshot on every authorization.
// No positive cache. A missing/unreadable policy must never restore issued seats.
export function currentDeskSeats(pair: Grant, link: Actors, onDeadline?: (date: string) => void): Actors | undefined {
  const path = process.env.NEXUS_DESK_ROSTER_PATH;
  if (!path) return pair.rosterDigest ? undefined : link;
  try {
    const roster: { routes: Route[]; tenants: Policy[] } = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(roster.routes) || !Array.isArray(roster.tenants)) return;
    const routes = roster.routes.filter((r) => r.pairId === pair.pairId);
    const route = routes[0];
    if (!route || routes.length !== 1 || route.enabled !== true || pair.epoch !== route.epoch ||
        route.crmTenantId !== pair.crmTenantId || route.deskTenantId !== pair.deskTenantId) return;
    const policies = [];
    const result: Actors = { crmActors: [], deskActors: [] };
    for (const side of ['crm','desk'] as const) {
      const tenantId = side === 'crm' ? pair.crmTenantId : pair.deskTenantId;
      const matches = roster.tenants.filter((p) => p.side === side && p.tenantId === tenantId);
      const policy = matches[0];
      if (!policy || matches.length !== 1 || policy.entitled !== true ||
          typeof policy.validUntil !== 'string' || !(Date.parse(policy.validUntil) > Date.now()) ||
          !Number.isSafeInteger(policy.seats) || policy.seats <= 0 ||
          !Array.isArray(policy.activeActors) || policy.activeActors.length > policy.seats ||
          !policy.activeActors.every((a) => typeof a === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(a))) return;
      const actors = new Set(policy.activeActors);
      if (actors.size !== policy.activeActors.length) return;
      const field = side === 'crm' ? 'crmActors' : 'deskActors';
      result[field] = (link[field] ?? []).filter((a) => actors.has(a));
      onDeadline?.(policy.validUntil);
      policies.push([policy.terms, policy.origin]);
    }
    // Bind the exact steward decision, terms and destinations to the issued grant.
    // Only seat changes and entitlement renewal can occur without a new epoch.
    if (pair.rosterDigest && pair.rosterDigest !== createHash('sha256')
      .update(JSON.stringify([route, ...policies])).digest('hex')) return;
    return result;
  } catch {
    return;
  }
}
