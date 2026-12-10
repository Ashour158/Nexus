import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveRouteRequirement, AUTHORIZED_RESOURCES } from '../route-authorization.js';

/**
 * Repo-wide coverage gate for central route authorization.
 *
 * The hook in `createService` can only enforce a path whose literal segments
 * name a permission namespace. Every other route stays on the older
 * authentication-only footing, which is exactly the gap this work exists to
 * close — so the list of unmapped namespaces is pinned here instead of being
 * left implicit.
 *
 * If this test fails after you added a route, you have one decision to make:
 *   * the path touches customer data  -> add a segment alias in
 *     route-authorization.ts (or a permission in rbac.ts PERMISSIONS), so the
 *     route is authorized centrally, or
 *   * it genuinely is not customer data -> add the segment to KNOWN_UNMAPPED
 *     below with the reason it needs no resource permission.
 */

const REPO_ROOT = resolve(__dirname, '../../../..');

/** Resources that MUST be enforced centrally. */
const REQUIRED_ENFORCED = [
  'accounts',
  'activities',
  'analytics',
  'audit',
  'blueprints',
  'campaigns',
  'commission',
  'contacts',
  'contracts',
  'data',
  'deals',
  'documents',
  'integrations',
  'invoices',
  'leads',
  'notes',
  'products',
  'quotes',
  'settings',
  'tickets',
  'users',
  'workflows',
];

/**
 * Namespaces that are deliberately NOT centrally authorized, with the reason.
 * Each one either carries no customer records (platform/infra/config), is
 * authenticated by its own token scheme (portal, booking), or already gates
 * every handler with an explicit `requirePermission(...)` that this hook would
 * only duplicate more coarsely.
 */
const KNOWN_UNMAPPED: ReadonlyArray<[string, string]> = [
  ['admin', 'outbox-relay admin surface, service-token gated'],
  ['ai', 'crm scoring helpers, permission-gated in-handler'],
  ['annotations', 'reporting metadata, permission-gated in-handler'],
  ['approval', 'approval-service, permission-gated in-handler'],
  ['assignment-rules', 'crm config, permission-gated in-handler'],
  ['auth', 'self-service session routes (login/refresh/logout/change-password)'],
  ['automation-rules', 'workflow config, permission-gated in-handler'],
  ['badges', 'incentive gamification metadata'],
  ['bi', 'reporting read models, permission-gated in-handler'],
  ['bulk', 'generic /bulk/:entity; the entity segment resolves when literal'],
  ['builder', 'workflow rule-builder shell: a static page with no data, which calls the API with the caller own token'],
  ['cadences', 'cadence config, permission-gated in-handler'],
  ['calendar', 'crm calendar link helpers'],
  ['chat', 'chatbot conversation surface'],
  ['coding-rules', 'metadata-service config'],
  ['commissions', 'finance commission read models, permission-gated in-handler'],
  ['company', 'auth-service tenant profile, permission-gated in-handler'],
  ['config', 'metadata-service config'],
  ['connection', 'email-sync provider connection'],
  ['contests', 'incentive gamification metadata'],
  ['conversations', 'chatbot conversation surface'],
  ['coprocessor', 'router-coprocessor internal surface'],
  ['custom-buttons', 'metadata-service UI config'],
  ['custom-fields', 'crm schema config, permission-gated in-handler'],
  ['custom-modules', 'metadata-service schema config'],
  ['dashboards', 'reporting layout, permission-gated in-handler'],
  ['data-quality', 'crm rollup read, permission-gated in-handler'],
  ['dlq', 'workflow dead-letter admin'],
  ['enrollments', 'cadence enrollment state, permission-gated in-handler'],
  ['entitlements', 'billing/ticket entitlement config'],
  ['escalation-rules', 'workflow config, permission-gated in-handler'],
  ['ext', 'public API surface; authenticated by its own API token scheme, not the session permission hook'],
  ['executions', 'workflow run history, permission-gated in-handler'],
  ['feature-flags', 'metadata-service flags'],
  ['field-permissions', 'field-level permission config; every UI reads it, admin writes are gated in-handler'],
  ['files', 'storage-service blob surface, permission-gated in-handler'],
  ['forecast-overrides', 'planning config, permission-gated in-handler'],
  ['formula', 'metadata-service formula config'],
  ['fulfillments', 'finance fulfillment surface'],
  ['global-sets', 'metadata-service picklist config'],
  ['graphql', 'GraphQL endpoints authorize inside their resolvers'],
  ['health', 'infrastructure probe'],
  ['history', 'crm generic history read'],
  ['inbox', 'email-sync inbox surface'],
  ['internal', 'service-to-service routes, x-service-token gated'],
  ['invitations', 'auth-service org invitations; every handler gated by requirePermission(USERS.INVITE | USERS.READ)'],
  ['journeys', 'workflow journey config, permission-gated in-handler'],
  ['knowledge', 'knowledge base, permission-gated in-handler'],
  ['layouts', 'metadata-service layout config'],
  ['links', 'reporting link config'],
  ['mail-accounts', 'comm-service mailbox config, permission-gated in-handler'],
  ['me', 'the caller’s own profile'],
  ['merge', 'crm merge helper, permission-gated in-handler'],
  ['messages', 'chatbot message surface'],
  ['oauth', 'integration oauth handshake'],
  ['oauth.v2.access', 'integration oauth handshake'],
  ['orders', 'finance order documents, permission-gated in-handler'],
  ['outbox', 'internal outbox relay surface'],
  ['payments', 'billing payment surface, permission-gated in-handler'],
  ['plans', 'billing plan catalogue (SaaS billing, out of CRM scope)'],
  ['portal', 'buyer portal, authenticated by its own HMAC session token'],
  ['presence', 'realtime presence'],
  ['profile', 'the caller’s own profile'],
  ['quote-automation-rules', 'finance config, permission-gated in-handler'],
  ['quote-projections', 'deals read model, permission-gated in-handler'],
  ['records', 'crm generic record surface, permission-gated in-handler'],
  ['recycle-bin', 'crm recycle bin, permission-gated in-handler'],
  ['related-lists', 'metadata-service config'],
  ['report-definitions', 'reporting config, permission-gated in-handler'],
  ['report-folders', 'reporting config, permission-gated in-handler'],
  ['runs', 'workflow run log and recent runs, permission-gated in-handler'],
  ['review', 'crm review workflow, permission-gated in-handler'],
  ['routing', 'crm lead routing config, permission-gated in-handler'],
  ['saved-reports', 'reporting user content, permission-gated in-handler'],
  ['saved-views', 'per-user UI preference, no customer records'],
  ['search', 'cross-resource search, scoped by the search service'],
  ['send', 'email-sync send surface'],
  ['sendMessage', 'chatbot message surface'],
  ['sequences', 'comm-service sequence config, permission-gated in-handler'],
  ['sla', 'workflow SLA config, permission-gated in-handler'],
  ['sla-policies', 'ticket SLA config, permission-gated in-handler'],
  ['subscriptions', 'billing/finance subscription surface, permission-gated in-handler'],
  ['sync', 'email-sync job surface'],
  ['tags', 'metadata-service tag config'],
  ['telephony', 'comm-service telephony config, permission-gated in-handler'],
  ['templates', 'comm-service templates, permission-gated in-handler'],
  ['territories', 'territory-service, permission-gated in-handler'],
  ['threads', 'email-sync thread surface'],
  ['threshold-alerts', 'workflow config, permission-gated in-handler'],
  ['timeline', 'crm record timeline, permission-gated in-handler'],
  ['token', 'integration token exchange'],
  ['translations', 'metadata-service i18n'],
  ['usage', 'billing usage metering (SaaS billing, out of CRM scope)'],
  ['users.identity', 'integration identity mapping'],
  ['validation-rules', 'crm rule config, permission-gated in-handler'],
  ['vendors', 'finance vendor surface, permission-gated in-handler'],
  ['webhooks', 'inbound provider webhooks, signature/service-token gated'],
  ['whatsapp', 'provider webhook + comm surface'],
  ['zatca', 'finance e-invoicing surface, permission-gated in-handler'],
  ['.well-known', 'JWKS public keys'],
  ['Messages.json', 'chatbot manifest'],
];

const KNOWN_UNMAPPED_SET = new Set(KNOWN_UNMAPPED.map(([segment]) => segment));

const ROUTE_CALL = /\.(?:get|post|patch|put|delete|head|options)\(\s*['"`]([^'"`]+)/g;
const ROUTE_OBJECT = /\.route\(\s*\{[\s\S]{0,400}?url:\s*['"`]([^'"`]+)/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

function routeLiterals(source: string): string[] {
  const found: string[] = [];
  for (const pattern of [ROUTE_CALL, ROUTE_OBJECT]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const path = match[1];
      if (!path || !path.startsWith('/')) continue;
      if (path.includes('${')) continue;
      found.push(path);
    }
  }
  return found;
}

function firstSegment(rawPath: string): string {
  const segments = (rawPath.split('?')[0] ?? '')
    .split('/')
    .filter((segment) => Boolean(segment) && !segment.startsWith(':'));
  if (segments[0] === 'api') segments.shift();
  if (segments[0] && /^v\d+$/.test(segments[0] as string)) segments.shift();
  return segments[0] ?? '';
}

describe('route authorization coverage', () => {
  const files = walk(join(REPO_ROOT, 'services'));
  const routes: Array<{ file: string; path: string; segment: string; enforced: boolean }> = [];

  for (const file of files) {
    for (const path of routeLiterals(readFileSync(file, 'utf8'))) {
      routes.push({
        file: file.replace(`${REPO_ROOT}/`, ''),
        path,
        segment: firstSegment(path),
        enforced: resolveRouteRequirement('POST', path).enforced,
      });
    }
  }

  it('scans a plausible number of routes', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(routes.length).toBeGreaterThan(500);
  });

  it('enforces every required customer-data resource', () => {
    for (const resource of REQUIRED_ENFORCED) {
      expect(AUTHORIZED_RESOURCES, resource).toContain(resource);
    }
  });

  it('has no unmapped namespace that is not explicitly documented', () => {
    const unknown = new Map<string, string>();
    for (const route of routes) {
      if (route.enforced) continue;
      if (!route.segment) continue;
      if (KNOWN_UNMAPPED_SET.has(route.segment)) continue;
      if (!unknown.has(route.segment)) unknown.set(route.segment, route.path);
    }
    const report = [...unknown.entries()].map(([segment, path]) => `${segment} (e.g. ${path})`);
    expect(
      report,
      `Unmapped route namespaces. Map the segment in PATH_SEGMENT_ALIASES so the route is ` +
        `authorized centrally, or add it to KNOWN_UNMAPPED with a reason:\n${report.join('\n')}`
    ).toEqual([]);
  });

  it('keeps the documented exceptions honest (no stale entries)', () => {
    const observed = new Set(routes.map((route) => route.segment).filter(Boolean));
    const stale = KNOWN_UNMAPPED.map(([segment]) => segment).filter((segment) => !observed.has(segment));
    expect(stale, `remove these from KNOWN_UNMAPPED: ${stale.join(', ')}`).toEqual([]);
  });
});
