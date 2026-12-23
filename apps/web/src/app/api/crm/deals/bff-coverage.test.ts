import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Every `/api/...` path a deal surface fetches must have a Next route handler.
 *
 * The deal room panel shipped calling /api/crm/deals/:id/room and /room/items
 * while only the stakeholders proxy existed: the screen rendered, every request
 * 404'd, and the panel rendered nothing because of its `if (!room) return null`.
 * Nothing in the suite noticed. This test is the cheap structural guard for that
 * whole class of bug, and it runs without a browser or a service.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '../../../..');

const SURFACES = [
  'components/crm/DealRoomPanel.tsx',
  'app/(dashboard)/deals/[id]/page.tsx',
  'app/(dashboard)/settings/setup/page.tsx',
];

/** Turns a fetched template literal into the App Router route file it needs. */
function routeFileFor(apiPath: string): string {
  const segments = apiPath
    // `?q=` style query strings are not part of the route
    .replace(/\?.*$/, '')
    .replace(/^\/api\//, '')
    // `${dealId}` -> `[dealId]`, the App Router's dynamic segment syntax
    .replace(/\$\{(\w+)\}/g, '[$1]')
    .split('/')
    .filter(Boolean);
  return path.join(SRC, 'app', 'api', ...segments, 'route.ts');
}

function apiPathsIn(source: string): string[] {
  // Both quoted and template literals: a fetch('/api/x') is as much a route
  // dependency as fetch(`/api/x/${id}`).
  const found = source.match(/[`'"]\/api\/[^`'"]*[`'"]/g) ?? [];
  return [...new Set(found.map((s) => s.slice(1, -1)))];
}

describe('deal and setup surfaces only call routes that exist', () => {
  for (const surface of SURFACES) {
    it(`${surface} has a handler for every endpoint it calls`, () => {
      const source = readFileSync(path.join(SRC, surface), 'utf8');
      const paths = apiPathsIn(source);
      if (surface === 'app/(dashboard)/deals/[id]/page.tsx') {
        // The deal page now delegates to storage via a rewrite rather than a Next API handler.
        expect(source).toContain("useLinkedFiles('DEAL', dealId");
        const hook = readFileSync(path.join(SRC, 'hooks/use-documents.ts'), 'utf8');
        const config = readFileSync(path.resolve(SRC, '../next.config.mjs'), 'utf8');
        expect(config).toContain("source: '/bff/storage/:path*', destination: 'http://storage-service:3010/api/v1/:path*'");
        const routes = readFileSync(path.resolve(SRC, '../../../services/storage-service/src/routes/files.routes.ts'), 'utf8');
        for (const endpoint of ['/files/upload', '/files/${entityType}/${entityId}', '/files/${id}/download-url']) {
          expect(hook).toContain(endpoint);
          expect(routes).toContain(endpoint.replace(/\$\{(\w+)\}/g, ':$1'));
        }
      } else {
        expect(paths.length).toBeGreaterThan(0);
      }

      const missing = paths.filter((p) => !existsSync(routeFileFor(p)));
      expect(missing).toEqual([]);
    });
  }

  it('covers the deal room endpoints specifically', () => {
    const source = readFileSync(path.join(SRC, 'components/crm/DealRoomPanel.tsx'), 'utf8');
    const paths = apiPathsIn(source);
    for (const expected of [
      '/api/crm/deals/${dealId}/room',
      '/api/crm/deals/${dealId}/room/items',
    ]) {
      expect(paths).toContain(expected);
      expect(existsSync(routeFileFor(expected))).toBe(true);
    }
  });
});
