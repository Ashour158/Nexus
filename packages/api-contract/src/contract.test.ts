import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { readContract } from './openapi.js';
import { normalizePath, scanServiceRoutes } from './route-table.js';

/**
 * The contract and the routes have to agree, in both directions.
 *
 * The failure this exists to catch is in the repository's history: screens and
 * documents written against endpoints that were never registered. So a documented
 * operation that no service answers is a failure, and so is a registered route
 * that no document mentions — otherwise the drift simply moves to the other side.
 *
 * A route can be knowingly left out of the prose, but only by naming it in
 * `x-nexus-undocumented` with a reason. That list is checked too: an entry for a
 * route that no longer exists is also a failure, so it cannot rot into fiction.
 */

const REPO_ROOT = resolve(__dirname, '../../..');
const CONTRACTS = ['records', 'search', 'activities', 'crm-deals', 'finance-quotes'] as const;

function contractPath(name: string): string {
  return resolve(REPO_ROOT, 'docs/openapi', name + '.v1.yaml');
}

const scans = new Map<string, ReturnType<typeof scanServiceRoutes>>();
function scanFor(service: string) {
  const cached = scans.get(service);
  if (cached) return cached;
  const scan = scanServiceRoutes(resolve(REPO_ROOT, 'services', service));
  scans.set(service, scan);
  return scan;
}

describe.each(CONTRACTS)('%s contract', (name) => {
  const contract = readContract(contractPath(name));
  const scan = scanFor(contract.service);

  const inScope = scan.routes
    .filter((route) =>
      contract.prefixes.some((prefix) => route.path === prefix || route.path.startsWith(prefix + '/'))
    )
    .map((route) => ({ ...route, path: normalizePath(route.path) }));

  it('declares a service that exists and a prefix that matches something', () => {
    expect(contract.service.length).toBeGreaterThan(0);
    expect(contract.prefixes.length).toBeGreaterThan(0);
    expect(inScope.length).toBeGreaterThan(0);
    for (const prefix of contract.prefixes) {
      expect(inScope.some(route => route.path === prefix || route.path.startsWith(prefix + '/')), prefix).toBe(true);
    }
  });

  it('does not document an operation the service does not register', () => {
    const registered = new Set(inScope.map((route) => route.method + ' ' + route.path));
    const phantom = contract.operations
      .filter((op) => !registered.has(op.method + ' ' + op.path))
      .map((op) => op.method + ' ' + op.path);
    expect(phantom, 'documented but not registered').toEqual([]);
  });

  it('does not leave a registered route undocumented without saying why', () => {
    const documented = new Set(contract.operations.map((op) => op.method + ' ' + op.path));
    const known = new Set(contract.undocumented.map((entry) => entry.method + ' ' + entry.path));
    const missing = inScope
      .filter((route) => !documented.has(route.method + ' ' + route.path))
      .filter((route) => !known.has(route.method + ' ' + route.path))
      .map((route) => route.method + ' ' + route.path);
    expect(missing, 'registered but neither documented nor inventoried').toEqual([]);
  });

  it('keeps the undocumented inventory honest', () => {
    const registered = new Set(inScope.map((route) => route.method + ' ' + route.path));
    const stale = contract.undocumented
      .filter((entry) => !registered.has(entry.method + ' ' + entry.path))
      .map((entry) => entry.method + ' ' + entry.path);
    expect(stale, 'inventoried but no longer registered').toEqual([]);
    for (const entry of contract.undocumented) {
      expect(entry.reason, entry.method + ' ' + entry.path).not.toBe('no reason given');
    }
  });

  it('can resolve every route the service registers', () => {
    expect(scan.dynamic, 'routes with a computed path are invisible to this check').toEqual([]);
  });
});

// The historical file remains subject to the OpenAPI compatibility gate.
// Pin all 21 operations independently of the current routes and verify where
// clients can migrate. Retired projections have no public one-to-one successor.
describe('retired deals-service v1 contract', () => {
  const historical = readContract(contractPath('deals'));
  const crm = readContract(contractPath('crm-deals'));
  const finance = readContract(contractPath('finance-quotes'));
  const crmOperations = [
    'GET /deals', 'POST /deals',
    'GET /deals/{id}', 'PATCH /deals/{id}', 'DELETE /deals/{id}',
    'PATCH /deals/{id}/stage', 'GET /forecast',
    'GET /pipelines', 'POST /pipelines',
    'GET /pipelines/{id}', 'PATCH /pipelines/{id}', 'DELETE /pipelines/{id}',
    'GET /pipelines/{id}/stages', 'POST /pipelines/{id}/stages',
    'PATCH /pipelines/{id}/stages/{stageId}', 'DELETE /pipelines/{id}/stages/{stageId}',
  ];
  const financeOperations = ['GET /quotes', 'GET /quotes/{id}'];
  const projections = [
    'GET /quote-projections/deal/{dealId}',
    'GET /quote-projections/account/{accountId}',
    'GET /quote-projections/contact/{contactId}',
  ];
  const under = (prefix: string, operations: string[]) =>
    operations.map(operation => operation.replace(' /', ' ' + prefix + '/'));

  it('retains the complete original operation inventory without exceptions', () => {
    expect(historical.service).toBe('deals-service');
    expect(historical.undocumented).toEqual([]);
    const expected = under('/api/v1/data', [...crmOperations, ...financeOperations, ...projections]);
    expect(historical.operations.map(op => op.method + ' ' + op.path).sort()).toEqual(expected.sort());
  });

  it('points clients at the live CRM and Finance operations', () => {
    expect(crm.service).toBe('crm-service');
    expect(finance.service).toBe('finance-service');
    const crmPaths = under('/api/v1', [...crmOperations, 'GET /deals/{id}/quote-projections']);
    const financePaths = under('/api/v1', financeOperations);
    expect(crm.operations.map(op => op.method + ' ' + op.path)).toEqual(expect.arrayContaining(crmPaths));
    expect(finance.operations.map(op => op.method + ' ' + op.path)).toEqual(expect.arrayContaining(financePaths));
  });

  it('does not silently revive an untracked legacy service or route', () => {
    expect(existsSync(resolve(REPO_ROOT, 'services', historical.service, 'src/routes'))).toBe(false);
    for (const service of [crm.service, finance.service]) {
      const oldRoutes = scanFor(service).routes.filter(route =>
        historical.prefixes.some(prefix => route.path === prefix || route.path.startsWith(prefix + '/'))
      );
      expect(oldRoutes).toEqual([]);
    }
  });
});
