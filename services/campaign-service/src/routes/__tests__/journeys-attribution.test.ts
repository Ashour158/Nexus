import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerJourneysRoutes } from '../journeys.routes.js';
import { registerAttributionRoutes } from '../attribution.routes.js';
import { registerEngageRoutes } from '../engage.routes.js';
import { createJourneysService } from '../../services/journeys.service.js';
import { createAttributionService } from '../../services/attribution.service.js';
import { createEngageService } from '../../services/engage.service.js';

/**
 * API-level checks for journeys, attribution and the internal engage route.
 *
 * Each test creates the thing through the API, runs it, and reads the result back
 * through the API. The workflow engine is a fake port because there is no broker
 * or workflow-service in a unit test; everything else (routes, services, tenant
 * scoping, permissions, the journey-to-engine handoff, the money) is the
 * production path.
 */

const TENANT = 'tenant_a';
const OTHER = 'tenant_b';

function matchesWhere(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date) && 'in' in (value as any)) {
      return ((value as any).in as unknown[]).includes(row[key]);
    }
    if (value === null) return row[key] === null || row[key] === undefined;
    return row[key] === value;
  });
}

function makeTable(prefix = 'id', uniqueCompoundKeys: string[][] = []) {
  const rows: any[] = [];
  let seq = 0;
  const findUniqueMatch = (where: any) => {
    for (const keys of uniqueCompoundKeys) {
      const compound = keys.join('_');
      if (where?.[compound]) {
        const target = where[compound];
        return rows.find((r) => keys.every((k) => r[k] === target[k]));
      }
    }
    return undefined;
  };
  return {
    rows,
    async create({ data }: any) {
      const row = { id: `${prefix}_${++seq}`, createdAt: new Date(), ...data };
      rows.push(row);
      return { ...row };
    },
    async findFirst({ where }: any) {
      const row = rows.find((r) => matchesWhere(r, where));
      return row ? { ...row } : null;
    },
    async findMany({ where, skip = 0, take = 100 }: any = {}) {
      return rows.filter((r) => matchesWhere(r, where)).slice(skip, skip + take).map((r) => ({ ...r }));
    },
    async count({ where }: any) {
      return rows.filter((r) => matchesWhere(r, where)).length;
    },
    async update({ where, data }: any) {
      const row = rows.find((r) => (where.id ? r.id === where.id : matchesWhere(r, where)));
      if (!row) throw new Error('row not found');
      Object.assign(row, data);
      return { ...row };
    },
    async upsert({ where, create, update }: any) {
      const found = findUniqueMatch(where);
      if (found) {
        Object.assign(found, update);
        return { ...found };
      }
      const row = { id: `${prefix}_${++seq}`, createdAt: new Date(), ...create };
      rows.push(row);
      return { ...row };
    },
    async updateMany({ where, data }: any) {
      const hit = rows.filter((r) => matchesWhere(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    async deleteMany({ where }: any) {
      const keep = rows.filter((r) => !matchesWhere(r, where));
      const count = rows.length - keep.length;
      rows.length = 0;
      rows.push(...keep);
      return { count };
    },
  };
}

function createFakePrisma() {
  return {
    campaign: makeTable('camp'),
    campaignMember: makeTable('cm', [['tenantId', 'campaignId', 'entityType', 'entityId']]),
    campaignEvent: makeTable('ce'),
    campaignAttribution: makeTable('att', [['tenantId', 'campaignId', 'dealId']]),
    segment: makeTable('seg'),
    segmentMember: makeTable('sm', [['tenantId', 'segmentId', 'entityId']]),
    marketingJourney: makeTable('mj'),
    marketingJourneyEnrollment: makeTable('mje', [['tenantId', 'journeyId', 'entityId']]),
  };
}

type EngineCall = { journeyId: string; entityId: string };
let engineCalls: EngineCall[];
let engineFails: Set<string>;
let engineState: Map<string, string>;

let app: FastifyInstance;
let prisma: ReturnType<typeof createFakePrisma>;
let currentUser: { sub: string; tenantId: string; permissions: string[] } | undefined;

beforeEach(async () => {
  engineCalls = [];
  engineFails = new Set();
  engineState = new Map();
  prisma = createFakePrisma();

  // A campaign, a segment with three members, and two campaigns for attribution.
  await prisma.campaign.create({
    data: { tenantId: TENANT, name: 'Spring launch', status: 'RUNNING', deletedAt: null, ownerId: 'u1' },
  });
  await prisma.campaign.create({
    data: { tenantId: TENANT, name: 'Quiet campaign', status: 'DRAFT', deletedAt: null, ownerId: 'u1' },
  });
  await prisma.segment.create({
    data: { tenantId: TENANT, name: 'CTOs', module: 'CONTACT', definition: {}, ownerId: 'u1', deletedAt: null },
  });
  for (const entityId of ['c1', 'c2', 'c3']) {
    await prisma.segmentMember.create({
      data: { tenantId: TENANT, segmentId: 'seg_1', entityId, module: 'CONTACT', snapshot: { email: `${entityId}@acme.com` } },
    });
  }

  const engine = {
    async enroll(_tenantId: string, journeyId: string, entityId: string) {
      if (engineFails.has(entityId)) throw new Error('workflow-service refused the enrollment (422)');
      engineCalls.push({ journeyId, entityId });
      engineState.set(entityId, 'ACTIVE');
      return { enrollmentId: `enr_${entityId}` };
    },
    async listEnrollments() {
      return {
        items: [...engineState.entries()].map(([entityId, status]) => ({
          id: `enr_${entityId}`,
          entityId,
          status,
          currentStepId: null,
          error: null,
        })),
        total: engineState.size,
      };
    },
  };

  app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('preValidation', async (request) => {
    (request as any).user = currentUser;
  });
  app.setErrorHandler(globalErrorHandler);
  await registerJourneysRoutes(app, createJourneysService(prisma as never, { engine: engine as any }));
  await registerAttributionRoutes(app, createAttributionService(prisma as never));
  await registerEngageRoutes(app, createEngageService(prisma as never));
  await app.ready();

  currentUser = {
    sub: 'u1',
    tenantId: TENANT,
    permissions: ['campaigns:read', 'campaigns:create', 'campaigns:update'],
  };
});

afterEach(async () => {
  await app.close();
});

const createJourney = (overrides: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/marketing/journeys',
    payload: {
      name: 'CTO nurture',
      campaignId: 'camp_1',
      workflowJourneyId: 'wj_1',
      segmentId: 'seg_1',
      ...overrides,
    },
  });

describe('journeys: launch enrolls the audience into the workflow engine', () => {
  it('enrolls every member of the segment and reads them back', async () => {
    const created = await createJourney();
    expect(created.statusCode).toBe(201);
    const id = JSON.parse(created.body).data.id;

    const launched = await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });
    expect(launched.statusCode).toBe(200);
    expect(JSON.parse(launched.body).data).toEqual({ enrolled: 3, failed: 0, audience: 3 });

    // the engine was actually asked to enroll each person, in the right journey
    expect(engineCalls).toHaveLength(3);
    expect(engineCalls.every((c) => c.journeyId === 'wj_1')).toBe(true);
    expect(engineCalls.map((c) => c.entityId).sort()).toEqual(['c1', 'c2', 'c3']);

    const enrollments = await app.inject({ method: 'GET', url: `/api/v1/marketing/journeys/${id}/enrollments` });
    const rows = JSON.parse(enrollments.body).data;
    expect(rows).toHaveLength(3);
    expect(rows.every((r: any) => r.status === 'ACTIVE')).toBe(true);
    expect(rows.map((r: any) => r.enrollmentId).sort()).toEqual(['enr_c1', 'enr_c2', 'enr_c3']);

    const journey = await app.inject({ method: 'GET', url: `/api/v1/marketing/journeys/${id}` });
    expect(JSON.parse(journey.body).data).toMatchObject({ status: 'ACTIVE', enrolledCount: 3 });
  });

  it('does not enroll the same person twice when launched again', async () => {
    const id = JSON.parse((await createJourney()).body).data.id;
    await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });
    await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });

    const enrollments = await app.inject({ method: 'GET', url: `/api/v1/marketing/journeys/${id}/enrollments` });
    expect(JSON.parse(enrollments.body).data).toHaveLength(3);
    expect(JSON.parse(enrollments.body).pagination.total).toBe(3);
  });

  it('records a refused enrollment against the person and enrolls the rest', async () => {
    engineFails.add('c2');
    const id = JSON.parse((await createJourney()).body).data.id;

    const launched = await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });
    expect(JSON.parse(launched.body).data).toEqual({ enrolled: 2, failed: 1, audience: 3 });

    const rows = JSON.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/marketing/journeys/${id}/enrollments` })).body
    ).data;
    const failed = rows.find((r: any) => r.entityId === 'c2');
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toContain('refused the enrollment');
    expect(rows.filter((r: any) => r.status === 'ACTIVE')).toHaveLength(2);
  });

  it('reads the engine back so the screen shows where people actually are', async () => {
    const id = JSON.parse((await createJourney()).body).data.id;
    await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });

    engineState.set('c1', 'COMPLETED');
    engineState.set('c3', 'EXITED');

    const refreshed = await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/refresh` });
    expect(JSON.parse(refreshed.body).data).toMatchObject({ updated: 2, total: 3 });

    const rows = JSON.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/marketing/journeys/${id}/enrollments` })).body
    ).data;
    const byEntity = Object.fromEntries(rows.map((r: any) => [r.entityId, r.status]));
    expect(byEntity).toEqual({ c1: 'COMPLETED', c2: 'ACTIVE', c3: 'EXITED' });
  });

  it('refuses to launch a journey with no audience attached', async () => {
    const created = await createJourney({ segmentId: undefined });
    const id = JSON.parse(created.body).data.id;
    const res = await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.message).toMatch(/Attach a segment/);
  });

  it('refuses to launch when the segment has not been evaluated', async () => {
    await prisma.segment.create({
      data: { tenantId: TENANT, name: 'Empty', module: 'CONTACT', definition: {}, ownerId: 'u1', deletedAt: null },
    });
    const created = await createJourney({ segmentId: 'seg_2' });
    const id = JSON.parse(created.body).data.id;
    const res = await app.inject({ method: 'POST', url: `/api/v1/marketing/journeys/${id}/launch` });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.message).toMatch(/no members yet/);
  });

  it('will not create a journey against a campaign from another tenant', async () => {
    const res = await createJourney({ campaignId: 'not_here' });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.message).toMatch(/does not exist in this tenant/);
  });

  it('keeps another tenant out of the journey', async () => {
    const id = JSON.parse((await createJourney()).body).data.id;
    currentUser = { ...currentUser!, tenantId: OTHER };
    const res = await app.inject({ method: 'GET', url: `/api/v1/marketing/journeys/${id}` });
    expect(res.statusCode).toBe(404);
  });
});

describe('attribution: a campaign carries a revenue number', () => {
  it('sums the deals credited to a campaign', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/campaigns/camp_1/attribution',
      payload: { dealId: 'd1', contactId: 'c1', amount: 12000 },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/campaigns/camp_1/attribution',
      payload: { dealId: 'd2', contactId: 'c2', amount: 8000 },
    });

    const summary = await app.inject({ method: 'GET', url: '/api/v1/campaigns/camp_1/attribution/summary' });
    expect(summary.statusCode).toBe(200);
    expect(JSON.parse(summary.body).data).toMatchObject({
      deals: 2,
      revenue: 20000,
      averageDeal: 10000,
      currency: 'USD',
    });
  });

  it('counts a deal once however many times it arrives', async () => {
    const payload = { dealId: 'd1', amount: 5000 };
    await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp_1/attribution', payload });
    await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp_1/attribution', payload: { ...payload, amount: 5000 } });

    const summary = await app.inject({ method: 'GET', url: '/api/v1/campaigns/camp_1/attribution/summary' });
    expect(JSON.parse(summary.body).data).toMatchObject({ deals: 1, revenue: 5000 });
  });

  it('refuses a negative amount', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/campaigns/camp_1/attribution',
      payload: { dealId: 'd9', amount: -100 },
    });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.message).toMatch(/zero or more/);
  });

  it('refuses to credit a campaign that does not exist here', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/campaigns/nope/attribution',
      payload: { dealId: 'd1', amount: 100 },
    });
    expect(res.statusCode).toBe(404);
  });

  it('ranks campaigns by revenue for the attribution screen', async () => {
    await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp_1/attribution', payload: { dealId: 'd1', amount: 900 } });
    await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp_2/attribution', payload: { dealId: 'd2', amount: 4000 } });

    const res = await app.inject({ method: 'GET', url: '/api/v1/attribution/summary' });
    const rows = JSON.parse(res.body).data;
    expect(rows[0]).toMatchObject({ campaignId: 'camp_2', revenue: 4000 });
    expect(rows[1]).toMatchObject({ campaignId: 'camp_1', revenue: 900 });
  });

  it('does not let another tenant read the numbers', async () => {
    await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp_1/attribution', payload: { dealId: 'd1', amount: 900 } });
    currentUser = { ...currentUser!, tenantId: OTHER };
    const res = await app.inject({ method: 'GET', url: '/api/v1/campaigns/camp_1/attribution/summary' });
    expect(res.statusCode).toBe(404);
  });
});

describe('engage: the engine recording a send', () => {
  const body = { tenantId: TENANT, entityId: 'c1', entityType: 'CONTACT', email: 'c1@acme.com' };

  it('refuses a caller without the internal token', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secret-token';
    const res = await app.inject({ method: 'POST', url: '/api/v1/internal/campaigns/camp_1/engage', payload: body });
    expect(res.statusCode).toBe(401);
  });

  it('records the send once and reports the member', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secret-token';
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/campaigns/camp_1/engage',
      headers: { 'x-internal-token': 'secret-token' },
      payload: body,
    });
    expect(first.statusCode).toBe(201);
    expect(JSON.parse(first.body).data).toMatchObject({ alreadyMember: false, status: 'SENT' });

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/campaigns/camp_1/engage',
      headers: { 'x-internal-token': 'secret-token' },
      payload: body,
    });
    expect(JSON.parse(second.body).data).toMatchObject({ alreadyMember: true });

    const members = await prisma.campaignMember.findMany({ where: { tenantId: TENANT, campaignId: 'camp_1' } });
    expect(members).toHaveLength(1);
    const events = await prisma.campaignEvent.findMany({ where: { tenantId: TENANT, campaignId: 'camp_1' } });
    expect(events).toHaveLength(2); // one send event per call, one member row
  });

  it('does not walk a member backwards out of a stronger state', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secret-token';
    await prisma.campaignMember.create({
      data: { tenantId: TENANT, campaignId: 'camp_1', entityType: 'CONTACT', entityId: 'c7', email: 'c7@acme.com', status: 'CONVERTED' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/campaigns/camp_1/engage',
      headers: { 'x-internal-token': 'secret-token' },
      payload: { tenantId: TENANT, entityId: 'c7' },
    });
    expect(JSON.parse(res.body).data.status).toBe('CONVERTED');
  });
});
