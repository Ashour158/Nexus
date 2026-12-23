import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { registerPipelinesRoutes } from './pipelines.routes.js';
import { pipelineFactory } from '../test/factories/pipeline.factory.js';
import { stageFactory } from '../test/factories/stage.factory.js';

const PIPELINE_ID = 'cpipeline0000000000000001';

function createMockPrisma() {
  const prisma = {
    pipeline: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    stage: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    deal: {
      count: vi.fn(),
    },
    $transaction: vi.fn(),
    $disconnect: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: unknown) =>
    typeof fn === 'function'
      ? (fn as (tx: typeof prisma) => unknown)(prisma)
      : fn
  );
  return prisma;
}

function createTestApp(prisma: ReturnType<typeof createMockPrisma>, permissions = ['*'], roles = ['SUPER_ADMIN']) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 'test@example.com', roles, permissions };
  });
  registerPipelinesRoutes(app, prisma as any);
  return app;
}

describe('pipelines routes', () => {
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    prisma = createMockPrisma();
  });

  it('rejects duplicate and blank stage names before writing and saves valid rows together', async () => {
    const app = createTestApp(prisma);
    const save = (names: string[]) => app.inject({
      method:'PUT', url:`/api/v1/pipelines/${PIPELINE_ID}/stages`,
      payload:names.map(name => ({ name, probability:20,rottenDays:10,isWon:false,isLost:false })),
    });
    try {
      expect((await save(['New',' new '])).statusCode).toBeGreaterThanOrEqual(400);
      expect((await save(['New',' '])).statusCode).toBeGreaterThanOrEqual(400);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      prisma.pipeline.findFirst.mockResolvedValue({id:PIPELINE_ID});
      prisma.stage.findMany.mockResolvedValue([]);
      prisma.stage.create.mockResolvedValue({id:'new'});
      const terminal = {name:'Closed Won',probability:100,rottenDays:0,isWon:true,isLost:false};
      const replace = (isWon:boolean) => app.inject({method:'PUT',url:`/api/v1/pipelines/${PIPELINE_ID}/stages`,
        payload:[{...terminal,isWon},{name:'New',probability:20,rottenDays:14,isWon:false,isLost:false}]});
      expect((await replace(false)).statusCode).toBeGreaterThanOrEqual(400);
      expect((await replace(true)).statusCode).toBe(200);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.stage.create).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it('keeps pipeline configuration read-only for non-superadmins even with wildcard permissions', async () => {
    const app = createTestApp(prisma, ['*'], ['ADMIN']);
    const path = '/api/v1/pipelines';
    const stage = '/' + PIPELINE_ID + '/stages';
    for (const [method, suffix] of [
      ['POST', ''], ['PATCH', '/' + PIPELINE_ID], ['DELETE', '/' + PIPELINE_ID],
      ['POST', '/' + PIPELINE_ID + '/restore'], ['POST', stage], ['PATCH', stage + '/id'],
      ['DELETE', stage + '/id'], ['POST', stage + '/id/restore'],
    ] as const) {
      const response = await app.inject({ method, url: path + suffix });
      expect(response.statusCode, method + ' ' + suffix).toBe(403);
    }
    expect(prisma.pipeline.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('shows only an active stage picker to sellers and preserves the settings write gate', async () => {
    const app = createTestApp(prisma, ['deals:read:own']);
    prisma.pipeline.findMany.mockResolvedValue([{ id: PIPELINE_ID }]);
    prisma.stage.findMany.mockResolvedValue([{ requiredFields: ['customFields.buyer'] }]);
    const path = '/api/v1/pipelines/' + PIPELINE_ID + '/stages';
    expect((await app.inject({ method: 'GET', url: '/api/v1/pipelines' })).statusCode).toBe(200);
    const options = prisma.pipeline.findMany.mock.calls[0][0];
    expect(options.where).toEqual({ tenantId: 'ten_test', isActive: true, deletedAt: null });
    expect(options.select).not.toHaveProperty('_count');
    expect(options.select.stages.select).not.toHaveProperty('entryConditions');
    expect((await app.inject({ method: 'GET', url: path })).json().data[0].requiredFields).toEqual(['customFields.buyer']);
    expect(prisma.stage.findMany.mock.calls[0][0]).toMatchObject({
      where: { tenantId: 'ten_test', pipelineId: PIPELINE_ID, pipeline: { isActive: true } },
      select: { requiredFields: true },
    });
    expect((await app.inject({ method: 'POST', url: path, payload: {} })).statusCode).toBe(403);
    const denied = createTestApp(prisma, []);
    expect((await denied.inject({ method: 'GET', url: path })).statusCode).toBe(403);
    expect((await denied.inject({ method: 'GET', url: '/api/v1/pipelines' })).statusCode).toBe(403);
  });

  it('GET /api/v1/pipelines returns pipelines', async () => {
    const app = createTestApp(prisma);
    prisma.pipeline.findMany.mockResolvedValue([pipelineFactory()]);

    const res = await app.inject({ method: 'GET', url: '/api/v1/pipelines' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('POST /api/v1/pipelines creates pipeline', async () => {
    const app = createTestApp(prisma);
    prisma.pipeline.findFirst.mockResolvedValue(null);
    prisma.pipeline.create.mockResolvedValue(pipelineFactory({ id: PIPELINE_ID }));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/pipelines',
      payload: { name: 'New Pipeline', type: 'sales', stages: [{ name: 'Stage 1', order: 0, probability: 10 }] },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
  });

  it('GET /api/v1/pipelines/:id returns pipeline', async () => {
    const app = createTestApp(prisma);
    prisma.pipeline.findFirst.mockResolvedValue(pipelineFactory({ id: PIPELINE_ID }));

    const res = await app.inject({ method: 'GET', url: `/api/v1/pipelines/${PIPELINE_ID}` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
  });

  it('GET /api/v1/pipelines/:id/stages returns stages', async () => {
    const app = createTestApp(prisma);
    prisma.pipeline.findFirst.mockResolvedValue(pipelineFactory({ id: PIPELINE_ID }));
    prisma.stage.findMany.mockResolvedValue([stageFactory()]);

    const res = await app.inject({ method: 'GET', url: `/api/v1/pipelines/${PIPELINE_ID}/stages` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
  });
});
