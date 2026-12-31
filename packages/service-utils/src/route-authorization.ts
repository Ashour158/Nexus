/**
 * Central route authorization.
 *
 * WHY THIS EXISTS
 * Per-route `requirePermission(...)` preHandlers are the primary gate, but they
 * are applied by hand in ~35 services and coverage is uneven: some route files
 * carry a check on every handler, others (bulk, dedup, forecast, record-locks,
 * parts of scoring) carry none. A route with no check is reachable by ANY
 * authenticated user of the tenant, including a READ_ONLY seat, and nothing in
 * CI noticed.
 *
 * This module derives a requirement from the URL itself, so every route that
 * touches a customer-data resource is authorized even when the handler forgot
 * to declare a permission. It is enforced centrally in `createService`'s
 * global preHandler (see server.ts), which means a new route is covered the day
 * it is written.
 *
 * DESIGN RULES (deliberately conservative, because a false DENY breaks the
 * product on day one and a false ALLOW leaks records):
 *
 *  1. A path is only "enforced" when one of its literal segments names a
 *     resource that exists in the permission catalogue (`PERMISSIONS` in
 *     rbac.ts) or in `PATH_SEGMENT_ALIASES`. Everything else stays on the
 *     existing authentication-only footing and is REPORTED at boot so the gap
 *     is visible instead of assumed away.
 *  2. The requirement is a UNION over every resource named in the path, so
 *     `/api/v1/deals/:id/notes` is satisfied by `deals:*` OR `notes:*`. This
 *     can never be stricter than the narrowest sensible reading, so it does not
 *     lock out a least-privilege seat that the route was designed for.
 *  3. Writes require a WRITE grant on at least one resource in the path; reads
 *     require a read grant (a write grant implies read access to the same
 *     resource, which is how every built-in role is defined).
 *  4. Scoped grants (`deals:read:own`, `deals:read:team`) are honoured through
 *     `checkPermission`, so record-level scoping keeps working; this hook only
 *     decides "may this principal act on this resource class at all".
 *
 * ESCAPE HATCH: `NEXUS_ROUTE_AUTHZ=off` disables the hook fleet-wide and logs a
 * warning at boot. It exists for a production rollback only.
 */

import { PERMISSIONS, checkPermission } from './rbac.js';

export type PermissionKind = 'read' | 'write';

/** Actions that only ever read data. Everything else in the catalogue is a write. */
const READ_ACTIONS: ReadonlySet<string> = new Set(['read', 'export', 'usage']);

interface CatalogueEntry {
  permission: string;
  resource: string;
  action: string;
  kind: PermissionKind;
}

function buildCatalogue(): CatalogueEntry[] {
  const entries: CatalogueEntry[] = [];
  for (const namespace of Object.values(PERMISSIONS as Record<string, Record<string, string>>)) {
    for (const permission of Object.values(namespace)) {
      if (typeof permission !== 'string') continue;
      const [resource, action] = permission.split(':');
      if (!resource || !action) continue;
      entries.push({
        permission,
        resource,
        action,
        kind: READ_ACTIONS.has(action) ? 'read' : 'write',
      });
    }
  }
  return entries;
}

const CATALOGUE = buildCatalogue();

const BY_RESOURCE = new Map<string, { read: string[]; write: string[] }>();
for (const entry of CATALOGUE) {
  const bucket = BY_RESOURCE.get(entry.resource) ?? { read: [], write: [] };
  const list = entry.kind === 'read' ? bucket.read : bucket.write;
  if (!list.includes(entry.permission)) list.push(entry.permission);
  BY_RESOURCE.set(entry.resource, bucket);
}

/** Every resource namespace the permission catalogue knows about. */
export const AUTHORIZED_RESOURCES: readonly string[] = [...BY_RESOURCE.keys()].sort();

/**
 * Path segment → permission namespace.
 *
 * A route's first literal segment is often a sub-resource ("deal-line-items",
 * "price-books") or an older plural that predates the catalogue. Mapping them
 * here keeps the union rule useful for nested paths without inventing new
 * permission strings that no role grants.
 *
 * A segment that is NOT listed here and NOT in the catalogue is treated as
 * unmapped (authentication-only + reported at boot). Adding a wrong alias is
 * worse than leaving a segment unmapped, so only exact synonyms belong here.
 */
export const PATH_SEGMENT_ALIASES: Readonly<Record<string, string>> = {
  // Metadata: anything that mutates or promotes schema is a settings
  // resource, not passive config, so the central hook gates it as well as
  // the in-handler requirePermission(PERMISSIONS.SETTINGS.*).
  environments: 'settings',
  promotions: 'settings',
  // CRM
  attribution: 'campaigns',
  marketing: 'campaigns',
  segments: 'campaigns',
  companies: 'accounts',
  'account-health': 'accounts',
  'account-contact-relations': 'accounts',
  'deal-line-items': 'deals',
  'deal-products': 'deals',
  'deal-team': 'deals',
  'deal-rooms': 'deals',
  'deal-dedup': 'deals',
  'deal-dedup-merge': 'deals',
  pipelines: 'deals',
  'personal-progress': 'deals',
  forecast: 'deals',
  forecasts: 'deals',
  quotas: 'deals',
  'win-loss-reasons': 'deals',
  competitors: 'deals',
  scoring: 'deals',
  'scoring-rules': 'deals',
  'record-locks': 'deals',
  'lead-scores': 'leads',
  meetings: 'activities',
  tasks: 'activities',
  'rep-steps': 'activities',
  enrich: 'contacts',
  enrichment: 'contacts',
  consents: 'contacts',
  'email-threads': 'contacts',
  sharing: 'deals',
  dedup: 'contacts',
  duplicates: 'contacts',
  'duplicate-rules': 'contacts',
  reports: 'analytics',
  operations: 'settings',
  // Service depth: CSAT, queues and routing rules are ticket work, so they
  // inherit the ticket permissions instead of inventing new strings no role
  // grants. (`knowledge` deliberately stays unmapped: KB reads are gated
  // in-handler by requireAnyPermission because they serve two audiences.)
  'service-estimates': 'quotes',
  'desk-bridge': 'tickets',
  csat: 'tickets',
  queues: 'tickets',
  'support-queues': 'tickets',
  'routing-rules': 'tickets',
  // Finance
  'price-books': 'products',
  'product-kits': 'products',
  rfqs: 'quotes',
  'discount-requests': 'quotes',
  'quote-templates': 'quotes',
  'quote-documents': 'quotes',
  'quote-esign': 'quotes',
  'guided-selling': 'quotes',
  configurator: 'quotes',
  cpq: 'quotes',
  'tax-rates': 'quotes',
  'tax-zones': 'quotes',
  currencies: 'quotes',
  'exchange-rates': 'quotes',
  // Data / import-export
  import: 'data',
  imports: 'data',
  export: 'data',
  'data-jobs': 'data',
  views: 'data',
  recycle: 'data',
  // Auth / administration
  roles: 'users', // Nested membership routes only. The role catalog has its own grants below.
  'api-keys': 'users',
  departments: 'users',
  levels: 'users',
  'org-chart': 'users',
  'data-ownership': 'users',
  sso: 'settings',
  'ip-restrictions': 'settings',
  tenants: 'settings',
  'audit-logs': 'audit',
  gdpr: 'data',
};

/**
 * Authenticated routes that legitimately need no resource permission: the
 * caller's own profile/session, tenant-wide search that is itself scoped, and
 * the GraphQL endpoint (whose resolvers do their own authorization).
 */
export const AUTH_ONLY_PREFIXES: readonly string[] = [
  '/api/v1/auth/',
  '/api/v1/me',
  '/api/v1/profile',
  '/api/v1/notifications',
  '/api/v1/graphql',
  '/graphql',
  '/api/v1/search',
  '/api/v1/presence',
];

export interface RouteRequirement {
  /** False when no path segment names a catalogue resource. */
  enforced: boolean;
  kind: PermissionKind;
  /** Permission namespaces named by the path. */
  resources: string[];
  /** Permissions that satisfy a read of this path. */
  read: string[];
  /** Permissions that satisfy a write to this path. */
  write: string[];
}

function literalSegments(rawPath: string): string[] {
  const path = (rawPath.split('?')[0] ?? '').split('#')[0] ?? '';
  const segments = path.split('/').filter((segment) => segment.length > 0);
  if (segments[0] === 'api') segments.shift();
  if (segments[0] && /^v\d+$/.test(segments[0] as string)) segments.shift();
  return segments.filter((segment) => !segment.startsWith(':') && !segment.startsWith('*'));
}

export function methodKind(method: string): PermissionKind {
  const upper = method.toUpperCase();
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS' ? 'read' : 'write';
}

/**
 * Resolve the permission requirement for a method + path.
 *
 * Pure and side-effect free so it can be unit tested and reused by the
 * coverage test that walks every route file in the repo.
 */
export function resolveRouteRequirement(method: string, rawPath: string): RouteRequirement {
  const kind = methodKind(method);
  const resources: string[] = [];
  const segments = literalSegments(rawPath);
  // Role definitions apply to the entire tenant. Match the role handlers here,
  // before resolving the legacy /users/:id/roles membership alias.
  if (segments[0] === 'roles') {
    const grants = PERMISSIONS.ROLES;
    if (kind === 'read') {
      return { enforced: true, kind, resources: ['roles'], read: [grants.READ + ':all'], write: [] };
    }
    const action = method.toUpperCase();
    const grant = action === 'POST' ? grants.CREATE : action === 'DELETE' ? grants.DELETE : grants.UPDATE;
    return { enforced: true, kind, resources: ['roles'], read: [], write: [grant + ':all'] };
  }
  // Personal calendar endpoints remain scoped to the authenticated subject.
  // Never extend these grants to the connector catalog or management routes.
  const calendarPath = rawPath.split(/[?#]/)[0]?.replace(/^\/api\/v1/, '');
  // Engagement events do not edit the article. All other mutations retain their normal guards.
  if (method.toUpperCase() === 'DELETE' && /^\/contacts\/[^/]+\/consents\/MARKETING$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['contacts'], read: [],
      write: [PERMISSIONS.CONTACTS.UPDATE, PERMISSIONS.MARKETING_CONSENT.WITHDRAW] };
  }
  if (method.toUpperCase() === 'POST' && /^\/knowledge\/articles\/[^/]+\/(view|helpful)$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['knowledge'], read: [], write: [PERMISSIONS.KNOWLEDGE.READ] };
  }
  if (method.toUpperCase() === 'POST' && /^\/orders\/[^/]+\/service-approval$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['quotes'], read: [], write: [PERMISSIONS.QUOTES.APPROVE] };
  }
  // Financial statement only. Ticket service requires invoice read as well.
  if (method.toUpperCase() === 'GET' && /^\/tickets\/[a-zA-Z0-9_-]+\/service-contribution$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['billing'], read: [PERMISSIONS.BILLING.READ], write: [] };
  }
  // Only the risk classification is available to contract readers. Ticket
  // routes also re-authorize the linked contract and account as this user.
  if (kind === 'read' && calendarPath === '/tickets/renewal-risk') {
    return { enforced: true, kind, resources: ['contracts'], read: [PERMISSIONS.CONTRACTS.READ], write: [] };
  }
  // This handoff does not modify the account. The CRM route additionally requires
  // the seller role, tenant opt-in, a named actor and access to a confirmed contact.
  if (method.toUpperCase() === 'POST' && /^\/accounts\/[^/]+\/desk\/intake(?:\/recover)?$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['accounts'], read: [], write: [PERMISSIONS.ACCOUNTS.READ] };
  }
  if (method.toUpperCase() === 'POST' && /^\/accounts\/[^/]+\/desk\/reply$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['tickets'], read: [], write: [PERMISSIONS.TICKETS.UPDATE] };
  }
  if (method.toUpperCase() === 'POST' && /^\/accounts\/[^/]+\/desk\/disconnect$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['integrations'], read: [], write: [PERMISSIONS.INTEGRATIONS.MANAGE] };
  }
  if (method.toUpperCase() === 'POST' && /^\/accounts\/[^/]+\/desk(?:\/recover)?$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['tickets'], read: [], write: [PERMISSIONS.TICKETS.CREATE] };
  }
  if (method.toUpperCase() === 'PATCH' && /^\/accounts\/[^/]+\/desk\/referrals\/[^/]+$/.test(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['deals'], read: [], write: [PERMISSIONS.DEALS.UPDATE] };
  }
  // This create-only action accepts a verified campaign member, never a
  // general ticket payload. The ticket service verifies visibility and tenant.
  if (method.toUpperCase() === 'POST' && calendarPath === '/tickets/campaign-handoff') {
    return { enforced: true, kind, resources: ['campaigns'], read: [], write: [PERMISSIONS.CAMPAIGNS.UPDATE] };
  }
  if (kind === 'read' && ['/integrations/calendar/events', '/integrations/calendar/status'].includes(calendarPath ?? '')) {
    return { enforced: true, kind, resources: ['integrations'], read: [PERMISSIONS.INTEGRATIONS.READ, PERMISSIONS.ACTIVITIES.READ], write: [] };
  }
  if (method.toUpperCase() === 'POST' && (calendarPath === '/integrations/calendar/events' || calendarPath === '/integrations/calendar/sync')) {
    const grant = calendarPath.endsWith('/sync') ? PERMISSIONS.ACTIVITIES.UPDATE : PERMISSIONS.ACTIVITIES.CREATE;
    return { enforced: true, kind, resources: ['integrations'], read: [], write: [PERMISSIONS.INTEGRATIONS.MANAGE, grant] };
  }
  if (kind === 'read' && segments.join('/') === 'reports/manager') {
    return { enforced: true, kind, resources: ['reports'], read: [PERMISSIONS.REPORTS.READ], write: [] };
  }
  for (const segment of segments) {
    const namespace = PATH_SEGMENT_ALIASES[segment] ?? segment;
    if (BY_RESOURCE.has(namespace) && !resources.includes(namespace)) {
      resources.push(namespace);
    }
  }
  if (resources.length === 0) {
    return { enforced: false, kind, resources: [], read: [], write: [] };
  }
  const read = new Set<string>();
  const write = new Set<string>();
  for (const resource of resources) {
    const bucket = BY_RESOURCE.get(resource);
    if (!bucket) continue;
    for (const permission of bucket.read) read.add(permission);
    for (const permission of bucket.write) write.add(permission);
  }
  if (kind === 'read' && segments.join('/') === 'org-chart') read.add(PERMISSIONS.REPORTS.READ + ':team');
  // Running an assigned transition must never confer blueprint design rights.
  if (resources.includes('blueprints')) {
    const path = rawPath.split(/[?#]/)[0] ?? '';
    if (method.toUpperCase() !== 'POST' || !/^(?:\/api)?(?:\/v[0-9]+)?\/blueprints\/records\/[^/]+\/[^/]+\/transition\/?$/.test(path)) {
      write.delete(PERMISSIONS.BLUEPRINTS.TRANSITION);
    }
  }
  return { enforced: true, kind, resources, read: [...read], write: [...write] };
}

export interface RouteAccessDecision {
  allowed: boolean;
  enforced: boolean;
  reason: string;
  resources: string[];
}

/**
 * Decide whether a principal's permission list may act on this method + path.
 *
 * Reads are satisfied by a read OR write grant on any resource in the path
 * (every built-in role that can write a resource can also read it). Writes need
 * an actual write grant. A principal with no permissions is denied on every
 * enforced path, which is the point: an authenticated READ_ONLY seat must not be
 * able to delete a deal just because a handler forgot its preHandler.
 */
export function evaluateRouteAccess(
  permissions: readonly string[],
  method: string,
  rawPath: string
): RouteAccessDecision {
  const requirement = resolveRouteRequirement(method, rawPath);
  if (!requirement.enforced) {
    return { allowed: true, enforced: false, reason: 'no customer-data resource in path', resources: [] };
  }
  const granted = Array.isArray(permissions) ? permissions : [];
  // Global wildcard short-circuits: a resource whose catalogue has no write
  // action (analytics, for example) would otherwise produce an empty candidate
  // list and deny even a SUPER_ADMIN.
  if (granted.includes('*')) {
    return {
      allowed: true,
      enforced: true,
      reason: 'global wildcard grant',
      resources: requirement.resources,
    };
  }
  const writeCandidates = requirement.write.length > 0 ? requirement.write : requirement.read;
  const candidates = requirement.kind === 'read' ? [...requirement.read, ...requirement.write] : writeCandidates;
  const allowed = candidates.some((permission) => checkPermission([...granted], permission));
  return {
    allowed,
    enforced: true,
    reason: allowed
      ? `holds ${requirement.kind} grant on ${requirement.resources.join('|')}`
      : `no ${requirement.kind} grant on ${requirement.resources.join('|')}`,
    resources: requirement.resources,
  };
}

/** True when the path is an authenticated route that needs no resource permission. */
export function isAuthOnlyRoute(rawPath: string): boolean {
  const path = rawPath.split('?')[0] ?? '';
  return AUTH_ONLY_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`) || path === prefix.replace(/\/$/, '')
  );
}

/** True when central route authorization is enabled (default: enabled). */
export function isRouteAuthorizationEnabled(): boolean {
  return !/^(off|open|false|0|disabled)$/i.test(process.env.NEXUS_ROUTE_AUTHZ ?? '');
}
