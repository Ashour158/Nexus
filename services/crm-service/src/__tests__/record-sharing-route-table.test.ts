/**
 * The route-table test: every GET that takes a record id under a sharing module
 * must be covered by the sharing guard.
 *
 * It enumerates the routes out of the route source files rather than from a list
 * kept by hand, so a sub-route added later fails this test instead of quietly
 * going uncovered. The failure message is the census: one line per route.
 *
 * WHY A STATIC TABLE AND NOT A BOOTED APP: the guard's contract is "this URL
 * shape is covered", and the shape is decided at registration time. Booting the
 * service would prove the routes exist but not that the shape covers them, and
 * it would need a database to do it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sharingGuardMatches, sharingModuleFor } from '../lib/record-sharing-guard.js';

const ROUTES_DIR = join(__dirname, '..', 'routes');
const RECORD_MODULE = /^(?:\/api\/v1)?\/(accounts|contacts|deals|leads|activities)\/:[A-Za-z]*[Ii]d(?:\/|$)/;

interface Route {
  method: string;
  url: string;
  file: string;
  line: number;
}

function routesTakingARecordId(): Route[] {
  const out: Route[] = [];
  const pattern = /\b(?:app|server|r|router)\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
  for (const file of readdirSync(ROUTES_DIR)) {
    if (!file.endsWith('.routes.ts')) continue;
    const text = readFileSync(join(ROUTES_DIR, file), 'utf8');
    for (const match of text.matchAll(pattern)) {
      const [whole, method, url] = match;
      if (!RECORD_MODULE.test(url)) continue;
      out.push({
        method: method.toUpperCase(),
        url,
        file,
        line: text.slice(0, match.index).split('\n').length,
      });
    }
  }
  return out;
}

describe('every record sub-route is covered by the sharing guard', () => {
  it('covers every GET that takes a record id', () => {
    const gets = routesTakingARecordId().filter((route) => route.method === 'GET');
    expect(gets.length, 'the enumeration found no routes; the pattern has drifted').toBeGreaterThan(20);
    const uncovered = gets.filter((route) => !sharingGuardMatches(route.url));
    const report = uncovered.map((route) => `  ${route.url}  (${route.file}:${route.line})`).join('\n');
    expect(uncovered.length, `${uncovered.length} GET sub-routes take a record id with no sharing guard:\n${report}`).toBe(0);
  });

  it('names the module each covered route belongs to, so the guard cannot guess', () => {
    const gets = routesTakingARecordId().filter((route) => route.method === 'GET');
    const unnamed = gets.filter((route) => sharingModuleFor(route.url) === null);
    expect(unnamed.map((route) => route.url)).toEqual([]);
  });
});
