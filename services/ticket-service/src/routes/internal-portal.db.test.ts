import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/ticket-client/index.js';
import { registerInternalPortalRoutes } from './internal-portal.routes.js';

const url = process.env.NEXUS_TEST_TICKET_DATABASE_URL;
if (url) {
  const { hostname, pathname } = new URL(url);
  const sharedCI = process.env.GITHUB_ACTIONS === 'true' && pathname === '/nexus_ticket';
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) ||
      !(sharedCI || /^\/(?:qa_[a-z0-9_]+|nexus_suite_ticket_service)$/.test(pathname))) {
    throw new Error('Use a local test database');
  }
}

it.skipIf(!url)('returns only account-scoped, customer-visible comments and omits private fields', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const app = Fastify();
  const tenantId = randomUUID();
  const other = randomUUID();
  const token = randomUUID();
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', token);
  try {
    await registerInternalPortalRoutes(app, Object.assign(raw, { $read: raw }), {} as never);
    await raw.ticket.create({ data: {
      tenantId, accountId: 'account', subject: 'Delivery', number: '1', tags: ['private'],
      requesterEmail: 'private@example.test', customFields: { attachments: ['private'] },
      comments: { create: [
        { tenantId, authorId: 'private', body: 'Visible' },
        { tenantId, authorId: 'private', body: 'private note', isInternal: true },
        { tenantId: other, authorId: 'private', body: 'private foreign note' },
      ] },
    } });
    await raw.ticket.createMany({ data: [
      { tenantId, accountId: 'another', subject: 'private', number: '2', tags: [] },
      { tenantId, accountId: 'account', subject: 'private', number: '3', tags: [], deletedAt: new Date() },
      { tenantId: other, accountId: 'account', subject: 'private', number: '4', tags: [] },
    ] });
    const path = '/api/v1/internal/accounts/account/tickets';
    expect((await app.inject(path)).statusCode).toBe(401);
    const response = await app.inject({ url: path, headers: { 'x-service-token': token, 'x-tenant-id': tenantId } });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toHaveLength(1);
    expect(response.json().data[0].comments).toMatchObject([{ body: 'Visible' }]);
    expect(response.body).not.toContain('private');
  } finally {
    vi.unstubAllEnvs();
    await raw.ticket.deleteMany({ where: { tenantId: { in: [tenantId, other] } } });
    await app.close();
    await raw.$disconnect();
  }
});
