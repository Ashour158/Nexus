import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerFunnelRoutes } from './funnel.routes.js';

it('denies analytics readers without deal scope before calling CRM', async () => {
  const app = Fastify();
  app.addHook('preHandler', async request => {
    Object.assign(request, { user: { tenantId: 'tenant', sub: 'marketer', permissions: ['analytics:read'] } });
  });
  await registerFunnelRoutes(app, {} as never);
  try {
    for (const route of ['analytics/funnel', 'analytics/win-loss', 'reports/pipeline', 'analytics/cohort']) {
      expect((await app.inject({ method: 'GET', url: '/api/v1/' + route })).statusCode).toBe(403);
    }
  } finally {
    await app.close();
  }
});
