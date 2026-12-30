import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { registerContactsRoutes } from '../../routes/contacts.routes.js';
import { verifyContactOwner } from '../../lib/contact-owner.js';

// Isolate directory and team HTTP calls. Real routes, sharing, revision,
// consent projections and notification outbox run against the migrated DB.
vi.mock('../../lib/team-resolver.js', () => ({ resolveTeamMemberIds: async (id: string) => [id] }));
vi.mock('../../lib/contact-owner.js', () => ({ verifyContactOwner: vi.fn() }));

const url = process.env.QA_CRM_DATABASE_URL;
it.skipIf(!url)('transfers to an imported staff ID, queues one notification and revokes the original owner', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/^\/qa_[a-z0-9_]+$/.test(target.pathname)) {
    throw new Error('Expected isolated QA database');
  }
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), first = 'sales-one', second = 'sales-two';
  const app = Fastify();
  let actor = first;
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async request => {
    Object.assign(request, { user: {
      sub: actor, tenantId, roles: ['SALES_REP'], permissions: ['contacts:read:own', 'contacts:update:own'],
    } });
  });
  const publisher = { publish: vi.fn().mockResolvedValue(undefined) };
  try {
    await registerContactsRoutes(app, db as never, publisher as never);
    const account = await db.account.create({ data: { tenantId, ownerId: first, name: 'Synthetic' } });
    const contact = await db.contact.create({ data: {
      tenantId, ownerId: first, accountId: account.id, firstName: 'Private', lastName: 'Buyer', tags: [], doNotEmail: true,
    } });
    const path = '/api/v1/contacts/' + contact.id;
    const read = () => app.inject({ method: 'GET', url: path });
    const write = (revision: Date, payload = { ownerId: second }) => app.inject({
      method: 'PATCH', url: path, headers: { 'if-match': JSON.stringify(revision) }, payload,
    });
    expect((await read()).statusCode).toBe(200);
    expect((await write(new Date(0))).statusCode).toBe(412);
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'notification.requested' } })).toBe(0);
    const handoff = await write(contact.updatedAt);
    expect(handoff.statusCode, handoff.body).toBe(200);
    expect(verifyContactOwner).toHaveBeenCalledWith(expect.objectContaining({ tenantId }), undefined, second);
    expect((await read()).statusCode).toBe(403);
    expect((await write(contact.updatedAt, { ownerId: first })).statusCode).toBe(403);
    actor = second;
    const received = await read();
    expect(received.statusCode, received.body).toBe(200);
    expect(received.json().data).toMatchObject({ ownerId: second, doNotEmail: true });
    expect((await write(new Date(received.json().data.updatedAt))).statusCode).toBe(200);
    const messages = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'notification.requested' } });
    expect(messages).toHaveLength(1);
    expect(messages[0].headers).toMatchObject({ tenantId, source: 'crm-service', eventType: 'notification.requested' });
    expect(messages[0].payload).toMatchObject({
      channel: 'in_app', recipientId: second, entityId: contact.id, notificationType: 'contact.assigned',
      actionUrl: '/contacts/' + contact.id,
    });
    expect(JSON.stringify(messages[0].payload)).not.toContain('Private');
  } finally {
    await app.close();
    await db.fieldChangeLog.deleteMany({ where: { tenantId } });
    await db.contact.deleteMany({ where: { tenantId } });
    await db.account.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 20_000);
