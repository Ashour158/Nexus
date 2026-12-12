/**
 * POST /api/v1/duplicates/check: who may ask, and what a match may say.
 *
 * WHAT IS PROVEN
 *   1. A caller without the module's READ permission is refused, and no
 *      duplicate lookup runs at all.
 *   2. A non-admin holding an explicit settings:view grant is refused. Settings
 *      access is not contact access, and the narrow grant must not widen into a
 *      duplicate read.
 *   3. A permitted caller gets ONLY the matches record-level sharing lets them
 *      read. A match owned by someone else under PRIVATE is not in `matches`.
 *   4. The same match under PUBLIC_READ_WRITE IS returned: the filter is a
 *      sharing decision, not a blanket refusal.
 *   5. A match the caller cannot read collapses to `hasUnreadableMatches: true`.
 *      The response body carries no id, no name and no email for it, so a later
 *      "helpful" change that adds detail fails these cases.
 *
 * The database is stubbed on purpose: these are authorization decisions in the
 * route, and they must hold whether or not a database is available to CI.
 */
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerDuplicateRulesRoutes } from './duplicate-rules.routes.js';
import { createDedupService } from '../services/dedup.service.js';

const MINE = 'contact_mine_0000000000001';
const THEIRS = 'contact_theirs_00000000001';

/** A prisma stub whose contact reads honour the `where` the route builds. */
function mockPrisma(options: { owd: { accessLevel: string; grantHierarchyAccess: boolean } | null; rows: Array<Record<string, unknown>> }) {
  const p: any = {
    contact: {
      findMany: vi.fn(async (args: any) => {
        const where = args?.where ?? {};
        const ids: string[] | undefined = where.id?.in;
        return options.rows.filter((row) => !ids || ids.includes(row.id as string));
      }),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    orgWideDefault: { findFirst: vi.fn().mockResolvedValue(options.owd) },
    sharingRule: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(options.owd ? { id: 'owd_1' } : null),
    },
    manualShare: { findMany: vi.fn().mockResolvedValue([]) },
    duplicateRule: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  return p;
}

function app(prisma: any, dedup: any, permissions: string[], roles: string[] = ['USER']) {
  const a = Fastify();
  a.addHook('preHandler', async (request) => {
    (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 't@example.com', roles, permissions };
  });
  registerDuplicateRulesRoutes(a as any, prisma, dedup);
  return a;
}

/**
 * The detector's shape: one entry per match, with the display projection the
 * warning needs. The projection is built inside the detector, so it is present
 * on every match the route receives, hidden ones included; carrying it through
 * the readability filter (or dropping it) is exactly what these cases pin.
 */
function dedupStub(matches: Array<{ recordId: string; name?: string | null; detail?: string | null }>) {
  return {
    checkRecord: vi.fn().mockResolvedValue(
      matches.map((match, i) => ({
        recordId: match.recordId,
        score: 95 - i,
        ruleId: 'rule_1',
        ruleName: 'Exact email',
        display: { name: match.name ?? null, detail: match.detail ?? null },
      }))
    ),
  };
}

const post = (a: any) =>
  a.inject({
    method: 'POST',
    url: '/api/v1/duplicates/check',
    payload: { module: 'contact', recordData: { email: 'someone@example.com' } },
  });

describe('POST /api/v1/duplicates/check', () => {
  it('refuses a caller without the module READ permission, and runs no lookup', async () => {
    const dedup = dedupStub([{ recordId: MINE }]);
    const a = app(mockPrisma({ owd: null, rows: [] }), dedup, ['contacts:create']);
    const res = await post(a);
    expect(res.statusCode).toBe(403);
    expect(dedup.checkRecord).not.toHaveBeenCalled();
  });

  it('refuses a non-admin with an explicit settings:view grant', async () => {
    const dedup = dedupStub([{ recordId: MINE }]);
    const a = app(mockPrisma({ owd: null, rows: [] }), dedup, ['settings:view'], ['MARKETING_MANAGER']);
    const res = await post(a);
    expect(res.statusCode).toBe(403);
    expect(dedup.checkRecord).not.toHaveBeenCalled();
  });

  it('returns only the matches the caller may read, and a bare boolean for the rest', async () => {
    const rows = [
      { id: MINE, ownerId: 'usr_test', territoryId: null },
      { id: THEIRS, ownerId: 'usr_other', territoryId: null },
    ];
    const a = app(
      mockPrisma({ owd: { accessLevel: 'PRIVATE', grantHierarchyAccess: false }, rows }),
      dedupStub([
        { recordId: MINE, name: 'Mine Person', detail: 'mine@example.com' },
        { recordId: THEIRS, name: 'Hidden Person', detail: 'hidden@example.com' },
      ]),
      ['contacts:read']
    );
    const res = await post(a);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.matches).toHaveLength(1);
    expect(body.data.matches[0].recordId).toBe(MINE);
    expect(body.data.isDuplicate).toBe(true);
    expect(body.data.hasUnreadableMatches).toBe(true);
    // The display projection survives the filter on a record the caller may read,
    // so the warning can name the match instead of showing a bare id.
    expect(body.data.matches[0].display).toEqual({ name: 'Mine Person', detail: 'mine@example.com' });
    // The hidden match leaves no trace: no id, no name, no email, no score, no count.
    expect(res.payload).not.toContain(THEIRS);
    expect(res.payload).not.toContain('Hidden Person');
    expect(res.payload).not.toContain('hidden@example.com');
    expect(Object.keys(body.data).sort()).toEqual(['hasUnreadableMatches', 'isDuplicate', 'matches', 'module']);
  });

  it('returns the same match when sharing allows it', async () => {
    const rows = [
      { id: MINE, ownerId: 'usr_test', territoryId: null },
      { id: THEIRS, ownerId: 'usr_other', territoryId: null },
    ];
    const a = app(mockPrisma({ owd: { accessLevel: 'PUBLIC_READ_WRITE', grantHierarchyAccess: false }, rows }), dedupStub([
      { recordId: MINE, name: 'Mine Person', detail: 'mine@example.com' },
      { recordId: THEIRS, name: 'Their Person', detail: 'theirs@example.com' },
    ]), ['contacts:read']);
    const res = await post(a);
    const body = res.json();
    expect(body.data.matches.map((m: { recordId: string }) => m.recordId)).toEqual([MINE, THEIRS]);
    expect(body.data.matches[1].display).toEqual({ name: 'Their Person', detail: 'theirs@example.com' });
    expect(body.data.hasUnreadableMatches).toBe(false);
  });

  it('says nothing hidden when every match is readable', async () => {
    const rows = [{ id: MINE, ownerId: 'usr_test', territoryId: null }];
    const a = app(mockPrisma({ owd: null, rows }), dedupStub([{ recordId: MINE }]), ['contacts:read']);
    const res = await post(a);
    const body = res.json();
    expect(body.data.matches).toHaveLength(1);
    expect(body.data.hasUnreadableMatches).toBe(false);
  });
});

/**
 * The same route with the REAL detector behind it, over a stubbed database. This
 * is the only place the display projection can be tested honestly: the cases
 * above stub the detector, so they prove the filter carries display through but
 * not that display holds what a person needs to tell two records apart.
 */
function realDetectorPrisma(options: {
  rows: Array<Record<string, unknown>>;
  owd: { accessLevel: string; grantHierarchyAccess: boolean } | null;
  matchFields: string[];
  stages?: Array<{ id: string; name: string }>;
}) {
  const p: any = {
    duplicateRule: {
      findMany: vi.fn(async () => [
        { id: 'rule_1', name: 'Configured rule', matchFields: options.matchFields, matchType: 'EXACT', threshold: null },
      ]),
    },
    stage: { findMany: vi.fn(async () => options.stages ?? []) },
    orgWideDefault: { findFirst: vi.fn(async () => options.owd) },
    sharingRule: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => (options.owd ? { id: 'owd_1' } : null)) },
    manualShare: { findMany: vi.fn(async () => []) },
  };
  const delegate = {
    findMany: vi.fn(async (args: any) => {
      const ids: string[] | undefined = args?.where?.id?.in;
      return options.rows.filter((row) => !ids || ids.includes(row.id as string));
    }),
  };
  p.deal = delegate;
  p.contact = delegate;
  return p;
}

describe('POST /api/v1/duplicates/check: the display projection, end to end', () => {
  it('names a readable deal match and gives its amount and stage, and leaks nothing else', async () => {
    const prisma = realDetectorPrisma({
      matchFields: ['name'],
      owd: { accessLevel: 'PUBLIC_READ_WRITE', grantHierarchyAccess: false },
      stages: [{ id: 'stage_neg', name: 'Negotiation' }],
      rows: [
        {
          id: 'deal_00000000000000001',
          tenantId: 'ten_test',
          name: 'Acme renewal',
          amount: 12000,
          currency: 'EGP',
          stageId: 'stage_neg',
          ownerId: 'usr_other',
          territoryId: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          internalNote: 'DO-NOT-LEAK',
        },
      ],
    });
    const a = Fastify();
    a.addHook('preHandler', async (request) => {
      (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 't@example.com', roles: ['USER'], permissions: ['deals:read'] };
    });
    registerDuplicateRulesRoutes(a as any, prisma, createDedupService(prisma) as any);
    const res = await a.inject({ method: 'POST', url: '/api/v1/duplicates/check', payload: { module: 'deal', recordData: { name: 'Acme renewal' } } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.matches).toHaveLength(1);
    expect(body.data.matches[0].display.name).toBe('Acme renewal');
    // The exact literal, pinned here and mirrored by a second test in the web
    // package (apps/web/src/lib/format.deal-detail.test.ts) that asserts the web
    // formatter produces the same string for the same inputs. Neither imports the
    // other; if either formatter's options change, one of the two goes red.
    expect(body.data.matches[0].display.detail).toBe('EGP 12,000 · Negotiation');
    // Nothing else from the record rides along.
    expect(res.payload).not.toContain('DO-NOT-LEAK');
    expect(res.payload).not.toContain('usr_other');
    expect(Object.keys(body.data.matches[0]).sort()).toEqual(['display', 'recordId', 'ruleId', 'ruleName', 'score']);
  });

  it('names a readable contact match and shows the contact point the rule matched on', async () => {
    const prisma = realDetectorPrisma({
      matchFields: ['phone'],
      owd: { accessLevel: 'PUBLIC_READ_WRITE', grantHierarchyAccess: false },
      rows: [
        {
          id: 'contact_0000000000000009',
          tenantId: 'ten_test',
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
          phone: '+201234567890',
          ownerId: 'usr_other',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
    });
    const a = Fastify();
    a.addHook('preHandler', async (request) => {
      (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 't@example.com', roles: ['USER'], permissions: ['contacts:read'] };
    });
    registerDuplicateRulesRoutes(a as any, prisma, createDedupService(prisma) as any);
    const res = await a.inject({ method: 'POST', url: '/api/v1/duplicates/check', payload: { module: 'contact', recordData: { phone: '+201234567890' } } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.matches).toHaveLength(1);
    expect(body.data.matches[0].display.name).toBe('Ada Lovelace');
    // The rule matched on phone, so the phone is what the warning shows.
    expect(body.data.matches[0].display.detail).toBe('+201234567890');
    expect(res.payload).not.toContain('usr_other');
  });
});
