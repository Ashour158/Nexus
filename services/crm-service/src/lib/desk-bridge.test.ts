import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { connection, summaryExpiry } from './desk-bridge.js';

it('checks current seats on both sides without restart and fails closed on missing or changed policy', () => {
  const root = mkdtempSync(join(tmpdir(), 'desk-seat-'));
  try {
    const route = { pairId: 'p', epoch: 1, enabled: true, crmTenantId: 'one', deskTenantId: 'two' };
    const expiresAt = new Date(Date.now() + 60000).toISOString();
    const policies = ['crm', 'desk'].map((side, i) => ({
      side, tenantId: i ? 'two' : 'one', entitled: true, seats: 2, validUntil: expiresAt,
      activeActors: ['a','b'], terms: 'v1', origin: 'https://' + side + '.example.test',
    }));
    const rosterDigest = createHash('sha256').update(JSON.stringify([
      route, ...policies.map(p => [p.terms,p.origin]),
    ])).digest('hex');
    const grant = { ...route, expiresAt, rosterDigest, secret: 'x'.repeat(32),
      deskOrigin: policies[1]!.origin, links: [{ confirmed: true, accountId: 'acme',
        scopes: ['summary'], crmActors: ['a','b'], deskActors: ['a','b'] }] };
    vi.stubEnv('NEXUS_DESK_BRIDGE',JSON.stringify([grant]));
    const path = join(root, 'roster.json');
    vi.stubEnv('NEXUS_DESK_ROSTER_PATH',path);
    const save = () => writeFileSync(path,JSON.stringify({ routes: [route], tenants: policies }));
    const read = () => connection('one','acme')!.link;
    expect(read).toThrow();
    save();
    expect(read().crmActors).toEqual(['a','b']);
    policies[1]!.validUntil = new Date(Date.now() + 30000).toISOString();
    save();
    expect(connection('one','acme')!.pair.expiresAt).toBe(policies[1]!.validUntil);
    policies[1]!.validUntil = new Date(Date.now() - 1).toISOString();
    save();
    expect(read).toThrow(expect.objectContaining({ statusCode: 503 }));
    policies[1]!.validUntil = expiresAt;
    policies[0]!.activeActors = ['b','new'];
    policies[1]!.activeActors = ['a'];
    save();
    expect(read().crmActors).toEqual(['b']);
    expect(read().deskActors).toEqual(['a']);
    policies[0]!.seats = 1;
    save();
    expect(read).toThrow();
    policies[0]!.seats = 2;
    policies[1]!.terms = 'v2';
    save();
    expect(read).toThrow();
    policies[1]!.terms = 'v1';
    route.enabled = false;
    save();
    expect(read).toThrow();
    writeFileSync(path, '{');
    expect(read).toThrow();
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('bounds the live summary by both peers and rejects invalid or expired Desk deadlines', () => {
  const soon = new Date(Date.now()+30000).toISOString();
  const later = new Date(Date.now()+90000).toISOString();
  expect(summaryExpiry(soon, {deskExpiresAt:later})).toBe(soon);
  expect(summaryExpiry(later, {deskExpiresAt:soon})).toBe(soon);
  expect(summaryExpiry(later, {})).toBe(later);
  for (const deskExpiresAt of ['not-a-date',null,new Date(0).toISOString()]) {
    expect(()=>summaryExpiry(later,{deskExpiresAt})).toThrow(expect.objectContaining({statusCode:503}));
  }
});
