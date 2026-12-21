import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/chatbot-client/index.js';
import { registerAgentsRoutes } from './agents.routes.js';

const url = process.env.NEXUS_TEST_CHATBOT_DATABASE_URL;
if (url && !/^postgresql:\/\/(?:[^@/]+@)?(?:127\.0\.0\.1|localhost):\d+\/(?:nexus_suite_chatbot_service|qa_[a-z_0-9]+)(?:\?|$)/.test(url)) {
  throw new Error('Use an isolated local chatbot test database');
}
it.skipIf(!url)('requires independent review, exact CRM versions and an unmodified receipt for undo', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const app = Fastify();
  const crm = Fastify();
  const tenantId = randomUUID();
  let sub = 'rep';
  let permissions = ['*'];
  const taskId = 'c000000000000000000000001';
  const task = { id: taskId, tenantId, ownerId: 'rep', status: 'PLANNED', type: 'TASK', priority: 'NORMAL',
    dueDate: new Date(0).toISOString(), updatedAt: new Date(1).toISOString() };
  let writes = 0, loseAck = false;
  crm.get('/api/v1/activities/' + taskId, async () => ({ success: true, data: task }));
  crm.patch('/api/v1/activities/' + taskId, async (req, reply) => {
    expect(req.headers.authorization).toBe('Bearer reviewer');
    expect(req.headers['if-match']).toBe(JSON.stringify(task.updatedAt));
    expect(Object.keys(req.body as object)).toEqual(['priority']);
    task.priority = (req.body as { priority: string }).priority;
    task.updatedAt = new Date(++writes + 1).toISOString();
    if (loseAck) return reply.code(502).send();
    return { success: true, data: task };
  });
  app.addHook('preHandler', async req => { req.user = { sub, permissions, tenantId } as never; });
  await registerAgentsRoutes(app, db);
  const post = (path: string) => app.inject({ method: 'POST', url: '/api/v1/ai/agents/' + path,
    headers: { authorization: 'Bearer ' + sub }, payload: path === 'priority-proposals' ? { taskId } : {} });
  try {
    const base = 'http://crm.local.test';
    vi.stubEnv('CRM_SERVICE_URL', base);
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      if (input !== base + '/api/v1/activities/' + taskId) throw new Error('Unexpected request');
      const response = await crm.inject({ method: init.method === 'GET' ? 'GET' : 'PATCH',
        url: new URL(input).pathname, headers: init.headers as Record<string,string>,
        payload: init.body as string | undefined });
      return new Response(response.body, { status: response.statusCode });
    });
    vi.stubEnv('AI_TASK_PRIORITY_ENABLED', 'false');
    expect((await post('priority-proposals')).statusCode).toBeGreaterThanOrEqual(400);
    vi.stubEnv('AI_TASK_PRIORITY_ENABLED', 'true');
    const propose = async () => {
      sub = 'rep';
      const proposal = await post('priority-proposals');
      expect(proposal.statusCode, proposal.body).toBe(201);
      const path = 'actions/' + proposal.json().data.id + '/';
      expect((await post(path + 'approve')).statusCode).toBeGreaterThanOrEqual(400);
      sub = 'reviewer';
      expect((await post(path + 'approve')).json().data.status).toBe('APPROVED');
      return path;
    };
    const path = await propose();
    permissions = ['settings:update'];
    expect((await post(path + 'execute')).statusCode).toBe(403);
    expect(writes).toBe(0);
    permissions = ['*'];
    const results = await Promise.all([post(path + 'execute'), post(path + 'execute')]);
    expect(results.filter(r => r.statusCode === 200)).toHaveLength(1);
    expect(writes).toBe(1);
    expect(task.priority).toBe('HIGH');
    expect((await post(path + 'undo')).json().data).toMatchObject({
      status: 'UNDONE', beforeSnapshot: { priority: 'NORMAL' }, afterSnapshot: { priority: 'HIGH', actor: 'reviewer' },
      proposedPayload: { undoReceipt: { priority: 'NORMAL', updatedAt: task.updatedAt } },
    });
    expect((await post(path + 'undo')).statusCode).toBeGreaterThanOrEqual(400);
    const second = await propose();
    expect((await post(second + 'execute')).statusCode).toBe(200);
    task.updatedAt = new Date(50).toISOString();
    expect((await post(second + 'undo')).statusCode).toBeGreaterThanOrEqual(400);
    expect(writes).toBe(3);
    task.priority = 'LOW';
    task.updatedAt = new Date(51).toISOString();
    const ambiguous = await propose();
    loseAck = true;
    for (const op of ['execute','execute','undo']) {
      expect((await post(ambiguous + op)).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(writes).toBe(4);
    expect(await db.agentActionLog.count({ where: { tenantId, status: 'FAILED' } })).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await app.close();
    await crm.close();
    await db.agentActionLog.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);
