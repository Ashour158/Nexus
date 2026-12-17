import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerAgentsRoutes } from './agents.routes.js';

it('restricts audit access and records a proposal decision without execution or fake undo', async () => {
  const app = Fastify();
  const action = { id: 'one', agentId: 'followup-agent', requestedBy: 'rep', tenantId: 'a', status: 'PROPOSED' };
  const update = vi.fn(async ({ data }) => ({ ...action, ...data }));
  const prisma = {
    agentActionLog: { findFirst: vi.fn(async () => action), update },
    agentAutonomyPolicy: { findFirst: vi.fn(async () => null) },
  };
  let sub = 'rep';
  let permissions = ['deals:read', 'deals:update'];
  app.addHook('preHandler', async req => { req.user = { sub, tenantId: 'a', permissions } as never; });
  await registerAgentsRoutes(app, prisma as never);
  const decide = (verb: string) => app.inject({ method: 'POST', url: '/api/v1/ai/agents/actions/one/' + verb });
  try {
    expect((await app.inject('/api/v1/ai/agents/actions')).statusCode).toBe(403);
    expect((await decide('approve')).statusCode).toBe(403);
    permissions = ['settings:update'];
    expect((await decide('approve')).statusCode).toBeGreaterThanOrEqual(400);
    sub = 'admin';
    const response = await decide('approve');
    expect(response.json().data).toMatchObject({ status: 'APPROVED', approvedBy: 'admin' });
    expect(update.mock.calls[0][0]).toMatchObject({ where: { tenantId: 'a', id: 'one', status: 'PROPOSED' } });
    action.status = 'EXECUTED';
    expect((await decide('undo')).statusCode).toBeGreaterThanOrEqual(400);
    expect(update).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});
