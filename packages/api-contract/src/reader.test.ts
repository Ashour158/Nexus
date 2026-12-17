import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { parseContract } from './openapi.js';
import { scanRouteSource } from './route-table.js';

describe('service contract reader', () => {
  const spec = [
    'x-nexus-service: example-service',
    'x-nexus-prefixes:',
    '  - /api/v1/items',
    'x-nexus-undocumented:',
    '  - POST /api/v1/items # import only',
    'paths:',
    '  /api/v1/items:',
    '    get: { responses: { "200": { description: OK } } }',
  ];

  it('reads prefixes, operations and exception reasons on CRLF and LF checkouts', () => {
    for (const newline of ['\r\n', '\n']) {
      const result = parseContract(spec.join(newline), 'example.yaml');
      expect(result.prefixes).toEqual(['/api/v1/items']);
      expect(result.operations).toEqual([{ method: 'GET', path: '/api/v1/items' }]);
      expect(result.undocumented).toEqual([{ method: 'POST', path: '/api/v1/items', reason: 'import only' }]);
    }
  });

  it('rejects exceptions without a reason', () => {
    expect(() => parseContract(spec.join('\n').replace(' # import only', ''), 'example.yaml')).toThrow(/reason/);
  });

  it('expands route aliases and object keys without treating comments as registrations', () => {
    const scan = scanRouteSource(`
      // r.get('/ghost', handler)
      const groups = { quotes: {}, invoices: {} };
      for (const [name, config] of Object.entries(groups)) {
        r.post(\`/\${name}/:id/notes\`, config, handler);
      }
      for (const alias of ['/primary', '/alias'] as const) r.get(alias, handler);
    `, 'routes.ts');
    expect(scan.dynamic).toEqual([]);
    expect(scan.routes.map(r => r.method + ' ' + r.path)).toEqual([
      'POST /quotes/:id/notes', 'POST /invoices/:id/notes', 'GET /primary', 'GET /alias',
    ]);
  });

  it('reports computed registrations it cannot resolve', () => {
    const scan = scanRouteSource("r.get('/prefix/' + process.env.SEGMENT, handler); r.post(unknown, handler)", 'routes.ts');
    expect(scan.dynamic.map(entry => entry.method)).toEqual(['GET', 'POST']);
  });
});

const contractsDir = resolve(__dirname, '../../../docs/openapi');
const specs = readdirSync(contractsDir).filter(file => /\.(yaml|yml|json)$/.test(file));

it.each(specs)('%s resolves every local reference', (file) => {
  const source = readFileSync(resolve(contractsDir, file), 'utf8');
  const spec = parse(source);
  const missing = new Set<string>();
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref' && typeof child === 'string' && child.startsWith('#/')) {
        const path = child.slice(2).split('/').map(part =>
          decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')
        );
        if (path.reduce((target, name) => target?.[name], spec) === undefined) missing.add(child);
      }
      visit(child);
    }
  }
  visit(spec);
  expect([...missing]).toEqual([]);
});
