import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerSegmentsRoutes } from '../segments.routes.js';
import { createSegmentsService } from '../../services/segments.service.js';

/**
 * API-level checks for segmentation.
 *
 * These run the real route module and the real service on a real Fastify
 * instance (inject, no socket) against an in-memory store, so what is verified is
 * the contract a screen or a campaign actually gets: create a segment, run it,
 * read the members back, and see the right records come out. The record source is
 * a fake standing in for the owning service, which is the one piece a unit test
 * cannot reach; everything between the definition and the stored membership is
 * the production code path.
 */

const TENANT = 'tenant_a';
const OTHER_TENANT = 'tenant_b';

const seedContacts = () => [
  { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@acme.com', title: 'CTO', ownerId: 'u1', customTier: 'gold' },
  { id: 'c2', firstName: 'Bob', lastName: 'Stone', email: 'bob@acme.com', title: 'CTO', ownerId: 'u1', customTier: 'silver' },
  { id: 'c3', firstName: 'Cy', lastName: 'Ng', email: 'cy@other.com', title: 'CTO', ownerId: 'u2', customTier: 'gold' },
  { id: 'c4', firstName: 'Dee', lastName: 'Park', email: 'dee@acme.com', title: 'VP Sales', ownerId: 'u1', customTier: 'gold' },
  { id: 'c5', firstName: 'Eli', lastName: 'Ross', email: 'eli@acme.com', title: 'CTO', ownerId: 'u2', customTier: 'bronze' },
];

let contacts = seedContacts();

function createFakePrisma() {
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;
  const segments: any[] = [];
  const members: any[] = [];
  const evaluations: any[] = [];
  const campaigns: any[] = [{ id: 'camp_1', tenantId: TENANT, name: 'Q1 outreach', deletedAt: null }];
  const campaignMembers: any[] = [];

  const matchesWhere = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([key, value]) => {
      if (value && typeof value === 'object' && 'in' in (value as any)) {
        return ((value as any).in as unknown[]).includes(row[key]);
      }
      // Prisma treats a null filter as "is null", which an absent column is.
      if (value === null) return row[key] === null || row[key] === undefined;
      return row[key] === value;
    });

  return {
    async $transaction<T>(callback: (tx: unknown) => Promise<T>) {
      const before = [segments.slice().map(row => ({...row})), members.slice()];
      try { return await callback(this); }
      catch (error) {
        segments.splice(0,segments.length,...before[0]);
        members.splice(0,members.length,...before[1]);
        throw error;
      }
    },
    segment: {
      async updateMany({ where, data }: any) {
        const rows = segments.filter(s => matchesWhere(s, where));
        for (const row of rows) Object.assign(row,data);
        return {count: rows.length};
      },
      async create({ data }: any) {
        const row = { id: nextId('seg'), updatedAt: new Date(), status: 'DRAFT', lastMemberCount: 0, createdAt: new Date(), ...data };
        segments.push(row);
        return { ...row };
      },
      async findFirst({ where }: any) {
        const row = segments.find((s) => matchesWhere(s, where));
        return row ? { ...row } : null;
      },
      async findMany({ where, skip = 0, take = 50 }: any) {
        return segments.filter((s) => matchesWhere(s, where)).slice(skip, skip + take).map((s) => ({ ...s }));
      },
      async count({ where }: any) {
        return segments.filter((s) => matchesWhere(s, where)).length;
      },
      async update({ where, data }: any) {
        const row = segments.find((s) => s.id === where.id);
        if (!row) throw new Error('segment not found');
        Object.assign(row, data);
        return { ...row };
      },
    },
    segmentMember: {
      async createMany({data}: any) {
        for (const row of data) await this.create({data:row});
        return { count:data.length };
      },
      async create({ data }: any) {
        const row = { id: nextId('sm'), addedAt: new Date(), lastSeenAt: new Date(), ...data };
        members.push(row);
        return { ...row };
      },
      async update({ where, data }: any) {
        const key = where.tenantId_segmentId_entityId;
        const row = members.find(
          (m) => m.tenantId === key.tenantId && m.segmentId === key.segmentId && m.entityId === key.entityId
        );
        if (!row) throw new Error('member not found');
        Object.assign(row, data);
        return { ...row };
      },
      async findMany({ where, skip = 0, take = 500 }: any) {
        return members.filter((m) => matchesWhere(m, where)).slice(skip, skip + take).map((m) => ({ ...m }));
      },
      async count({ where }: any) {
        return members.filter((m) => matchesWhere(m, where)).length;
      },
      async deleteMany({ where }: any) {
        const keep = members.filter((m) => !matchesWhere(m, where));
        const removed = members.length - keep.length;
        members.length = 0;
        members.push(...keep);
        return { count: removed };
      },
    },
    segmentEvaluation: {
      async create({ data }: any) {
        const row = { id: nextId('ev'), candidates: 0, matched: 0, added: 0, removed: 0, durationMs: 0, ...data };
        evaluations.push(row);
        return { ...row };
      },
      async update({ where, data }: any) {
        const row = evaluations.find((e) => e.id === where.id);
        if (!row) throw new Error('evaluation not found');
        Object.assign(row, data);
        return { ...row };
      },
      async findMany({ where, take = 10 }: any) {
        // The real query orders newest first; the fake does too, so a test cannot
        // pass on insertion order alone.
        return evaluations
          .filter((e) => matchesWhere(e, where))
          .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
          .slice(0, take)
          .map((e) => ({ ...e }));
      },
    },
    campaign: {
      async findFirst({ where }: any) {
        const row = campaigns.find((c) => matchesWhere(c, where));
        return row ? { ...row } : null;
      },
    },
    campaignMember: {
      async createMany({ data }: any) {
        let count = 0;
        for (const row of data) {
          const exists = campaignMembers.some(
            (m) => m.tenantId === row.tenantId && m.campaignId === row.campaignId && m.entityId === row.entityId
          );
          if (!exists) {
            campaignMembers.push({ id: nextId('cm'), status: 'PENDING', ...row });
            count += 1;
          }
        }
        return { count };
      },
      async findMany({ where }: any) {
        return campaignMembers.filter((m) => matchesWhere(m, where));
      },
    },
  };
}

let app: FastifyInstance;
let currentUser: { sub: string; tenantId: string; permissions: string[]; roles: string[] } | undefined;

beforeEach(async () => {
  // A fresh app and a fresh store per test: one test cannot pass because another
  // test left a row behind.
  app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('preValidation', async (request) => {
    (request as any).user = currentUser;
  });
  app.setErrorHandler(globalErrorHandler);

  const prisma = createFakePrisma();
  const segments = createSegmentsService(prisma as never, {
    addMembers: async (tenantId, campaignId, rows) => {
      const result = await prisma.campaignMember.createMany({ data: rows.map(row => ({ ...row, tenantId, campaignId })) });
      return { added: result.count, requested: rows.length };
    },
    records: { list: async () => contacts.map((c) => ({ ...c })) },
    fields: { fieldsFor: async () => ['customTier'] },
  });
  await registerSegmentsRoutes(app, segments);
  await app.ready();

  contacts = seedContacts();
  currentUser = {
    sub: 'u1',
    tenantId: TENANT,
    permissions: ['campaigns:read', 'campaigns:create', 'campaigns:update', 'campaigns:delete'],
    roles: ['MARKETING_MANAGER'],
  };
});

afterEach(async () => {
  await app.close();
});

const ctoAtAcme = {
  module: 'contact',
  match: 'ALL',
  conditions: [
    { field: 'email', operator: 'contains', value: '@acme.com' },
    { field: 'title', operator: 'eq', value: 'CTO' },
  ],
};

async function createSegment(definition: unknown = ctoAtAcme) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/segments',
    payload: { name: 'CTOs at Acme', definition },
  });
}

describe('segments: create, evaluate, read back', () => {
  it('creates a segment and returns it with a plain-language description', async () => {
    const res = await createSegment();
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.data.module).toBe('CONTACT');
    expect(body.data.description).toContain('Every contact where');
    expect(body.data.lastMemberCount).toBe(0);
  });

  it('does not expose historical member identities after CRM access changes', async () => {
    const id = JSON.parse((await createSegment()).body).data.id;
    await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });
    const original = contacts;
    contacts = [];
    const refused = await app.inject({ method:'POST', url:`/api/v1/segments/${id}/evaluate` });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    contacts = original;
    const preserved = await app.inject({method:'GET',url:`/api/v1/segments/${id}/members`});
    expect(preserved.json().data).toHaveLength(3);
    contacts = [];
    const response = await app.inject({ method: 'GET', url: `/api/v1/segments/${id}/members` });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual([]);
    expect(response.body).not.toContain('ada@acme.com');
  });

  it('selects exactly the records that match, and reading members back proves it', async () => {
    const created = await createSegment();
    const id = JSON.parse(created.body).data.id;

    const evaluated = await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });
    expect(evaluated.statusCode).toBe(200);
    const result = JSON.parse(evaluated.body).data;
    // five contacts, three are CTOs at acme.com (c1, c2, c5)
    expect(result.candidates).toBe(5);
    expect(result.matched).toBe(3);
    expect(result.added).toBe(3);

    const members = await app.inject({ method: 'GET', url: `/api/v1/segments/${id}/members` });
    expect(members.statusCode).toBe(200);
    const rows = JSON.parse(members.body).data;
    expect(rows.map((r: any) => r.entityId).sort()).toEqual(['c1', 'c2', 'c5']);
    expect(rows[0].snapshot.email).toBeTruthy();

    const segment = await app.inject({ method: 'GET', url: `/api/v1/segments/${id}` });
    const segmentBody = JSON.parse(segment.body).data;
    expect(segmentBody.lastMemberCount).toBe(3);
    expect(segmentBody.status).toBe('ACTIVE');
  });

  it('drops a member that stops matching and keeps the rest', async () => {
    const created = await createSegment();
    const id = JSON.parse(created.body).data.id;
    await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });

    contacts = contacts.map((c) => (c.id === 'c1' ? { ...c, title: 'Advisor' } : c));

    const again = await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });
    const result = JSON.parse(again.body).data;
    expect(result.matched).toBe(2);
    expect(result.removed).toBe(1);

    const members = await app.inject({ method: 'GET', url: `/api/v1/segments/${id}/members` });
    expect(JSON.parse(members.body).data.map((r: any) => r.entityId).sort()).toEqual(['c2', 'c5']);
  });

  it('previews a definition without saving anything', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/segments/preview',
      payload: { module: 'contact', match: 'ANY', conditions: [{ field: 'customTier', operator: 'eq', value: 'gold' }] },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body).data;
    expect(body.matched).toBe(3);
    expect(body.sample).toHaveLength(3);

    const list = await app.inject({ method: 'GET', url: '/api/v1/segments' });
    expect(JSON.parse(list.body).data).toHaveLength(0);
  });

  it('records each evaluation so a run can be read afterwards', async () => {
    const created = await createSegment();
    const id = JSON.parse(created.body).data.id;
    await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });
    await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });

    const res = await app.inject({ method: 'GET', url: `/api/v1/segments/${id}/evaluations` });
    const rows = JSON.parse(res.body).data;
    expect(rows).toHaveLength(2);
    expect(rows.every((r: any) => r.status === 'SUCCESS')).toBe(true);
    expect(rows.every((r: any) => r.candidates === 5)).toBe(true);
    // The first run added everybody; the second run, over the same records, added nobody.
    expect(rows.map((r: any) => r.added).sort()).toEqual([0, 3]);
  });

  it('attaches the segment membership to a campaign, once', async () => {
    const created = await createSegment();
    const id = JSON.parse(created.body).data.id;
    await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });

    const first = await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/attach`, payload: { campaignId: 'camp_1' } });
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body).data).toMatchObject({ attached: 3, alreadyPresent: 0, segmentSize: 3 });

    const second = await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/attach`, payload: { campaignId: 'camp_1' } });
    expect(JSON.parse(second.body).data).toMatchObject({ attached: 0, alreadyPresent: 3 });
  });

  it('refuses to attach an unevaluated segment', async () => {
    const created = await createSegment();
    const id = JSON.parse(created.body).data.id;
    const res = await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/attach`, payload: { campaignId: 'camp_1' } });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.message).toMatch(/no members yet/);
  });
});

describe('segments: boundaries', () => {
  it('rejects a definition that references a field the module does not have', async () => {
    const res = await createSegment({
      module: 'contact',
      conditions: [{ field: 'amount', operator: 'gt', value: 10 }],
    });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.message).toMatch(/not a field on contact/);
  });

  it('keeps one tenant out of another tenant segment', async () => {
    const created = await createSegment();
    const id = JSON.parse(created.body).data.id;

    currentUser = { ...currentUser!, tenantId: OTHER_TENANT };
    const res = await app.inject({ method: 'GET', url: `/api/v1/segments/${id}` });
    expect(res.statusCode).toBe(404);

    const evaluate = await app.inject({ method: 'POST', url: `/api/v1/segments/${id}/evaluate` });
    expect(evaluate.statusCode).toBe(404);
  });

  it('requires the campaign permission to create a segment', async () => {
    currentUser = { ...currentUser!, permissions: ['deals:read'] };
    const res = await createSegment();
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.message).toContain('campaigns:create');
  });

  it('requires a user at all', async () => {
    currentUser = undefined;
    const res = await app.inject({ method: 'GET', url: '/api/v1/segments' });
    expect(res.statusCode).toBe(401);
  });
});
