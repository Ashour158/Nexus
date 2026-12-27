import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { registerAccountsRoutes } from './accounts.routes.js';
import * as team from '../lib/team-resolver.js';
import { registerReviewRoutes } from './review.routes.js';

const url = process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.QA_CRM_DATABASE_URL;

it.skipIf(!url)('binds both account review entry points to a revision and serializes opposite decisions', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1','localhost','[::1]'].includes(target.hostname) ||
      !/^\/(qa_[a-z0-9_]+|nexus_suite_crm_service|nexus_crm|nexus_verify_crm)$/.test(target.pathname)) {
    throw Error('Expected isolated local CRM database');
  }
  const db = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
  let bindings = 0;
  db.$on('query', ({ query }) => {
    if (query.startsWith('SELECT set_config(')) bindings++;
  });
  const tenantId = randomUUID(), ownerId = randomUUID(), reviewer = randomUUID();
  const app = Fastify();
  const publish = vi.fn().mockResolvedValue(null);
  const directory = vi.spyOn(team, 'resolveTeamMemberIds').mockImplementation(async id => [id]);
  try {
    app.addHook('onRequest', async request => {
      Object.assign(request, { user: {
        tenantId, sub: request.headers.actor ?? ownerId, email: 'test@example.invalid',
        roles: request.headers.masked ? ['SALES_REP'] : ['ADMIN'],
        permissions: request.headers.restricted ? ['settings:update', 'settings:read'] : ['*'],
      } });
    });
    await registerAccountsRoutes(app, db as never, { publish } as never);
    await registerReviewRoutes(app, db as never, { publish } as never);
    const seller = Fastify();
    seller.addHook('preHandler', (request, _reply, done) => {
      Object.assign(request, { user: { tenantId, sub: ownerId, email: 'seller@example.invalid',
        roles: ['SALES_REP'], permissions: ['accounts:read:own', 'accounts:update'] } });
      runInTenantScope({ tenantId }, done);
    });
    try {
      const scoped = createTenantScopedClient(db, { onMissingTenant: 'throw' });
      await registerAccountsRoutes(seller, scoped as never, { publish: vi.fn().mockResolvedValue(null) } as never);
      const owned = await db.account.create({ data: { tenantId, ownerId, name: 'Seller account', phone: '123456789' } });
      await db.fieldPermission.create({ data: {
        tenantId, module: 'account', field: 'phone', roleName: 'SALES_REP', canRead: false, canEdit: false,
      } });
      const path = '/api/v1/accounts/' + owned.id;
      bindings = 0;
      const read = await seller.inject({ method: 'GET', url: path });
      expect(read.statusCode, read.body).toBe(200);
      expect(read.body).not.toContain('123456789');
      expect(bindings).toBe(1);
      const edit = () => seller.inject({
        method: 'PATCH', url: path, payload: { description: 'Edited' },
        headers: { 'if-match': '"' + owned.updatedAt.toISOString() + '"' },
      });
      bindings = 0;
      const saved = await edit();
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().data.description).toBe('Edited');
      expect(saved.body).not.toContain('123456789');
      expect(bindings).toBeLessThanOrEqual(7);
      expect((await edit()).statusCode).toBe(412);
      await db.account.update({ where: { id: owned.id }, data: { ownerId: reviewer } });
      expect((await edit()).statusCode).toBe(403);
      expect((await seller.inject({ method: 'GET', url: path })).statusCode).toBe(403);
    } finally {
      await seller.close();
    }
    const account = await db.account.create({ data: { tenantId, ownerId, name: 'Before' } });
    const recordId = account.id;
    await db.reviewProcessConfig.create({ data: { tenantId, module: 'account', fields: ['name'] } });
    const submit = (direct: boolean, revision: Date) => app.inject({
      method: direct ? 'POST' : 'PATCH',
      url: direct ? '/api/v1/review/submit' : '/api/v1/accounts/' + recordId,
      headers: { 'if-match': '"' + revision.toISOString() + '"' },
      payload: direct ? { module: 'account', recordId, changes: { name: 'After' } } : { name: 'After' },
    });
    const decide = (id: string, decision: string, actor: string, restricted = false) => app.inject({
      method: 'POST', url: '/api/v1/review/' + id + '/' + decision,
      headers: { actor, ...(restricted && { restricted: 'yes' }) }, payload: {},
    });
    for (const direct of [false,true]) expect((await submit(direct, new Date(0))).statusCode).toBe(412);
    expect(await db.pendingChange.count({ where: { tenantId } })).toBe(0);
    const held = await submit(false, account.updatedAt);
    expect(held.statusCode).toBe(202);
    const id = held.json().pendingChangeId;
    expect((await decide(id, 'approve', ownerId)).statusCode).toBe(403);
    expect((await decide(id, 'approve', reviewer, true)).statusCode).toBe(403);
    expect((await decide(id, 'reject', reviewer, true)).statusCode).toBe(403);
    const list = (headers: Record<string, string>) => app.inject({
      method: 'GET', url: '/api/v1/review/pending', headers,
    });
    expect((await list({ restricted: 'yes' })).json().data).toEqual([]);
    expect((await list({ actor: reviewer, masked: 'yes' })).json().data).toEqual([]);
    await db.fieldPermission.create({ data: {
      tenantId, module: 'account', field: 'name', roleName: 'SALES_REP', canRead: false, canEdit: false,
    } });
    const masked = await list({ masked: 'yes' });
    expect(masked.json().data).toEqual([expect.objectContaining({
      changes: {}, displayName: null, restricted: true, canApprove: false, canReject: false,
    })]);
    expect(masked.body).not.toMatch(/Before|After/);
    expect((await app.inject({ method: 'POST', url: '/api/v1/review/' + id + '/reject',
      headers: { masked: 'yes' }, payload: {} })).statusCode).toBe(403);
    expect((await list({ actor: reviewer })).json().data[0]).toMatchObject({ canApprove: true, stale: false });
    const changed = await db.account.update({ where: { id: recordId }, data: { name: 'Concurrent edit' } });
    expect((await decide(id, 'approve', reviewer)).statusCode).toBe(412);
    expect(await db.pendingChange.findUnique({ where: { id } })).toMatchObject({ status: 'PENDING' });
    expect(publish).not.toHaveBeenCalled();
    expect((await decide(id, 'reject', reviewer)).statusCode).toBe(200);
    expect((await decide(id, 'approve', reviewer)).statusCode).toBe(409);
    const direct = await submit(true, changed.updatedAt);
    expect(direct.statusCode).toBe(201);
    const fresh = direct.json().data.id;
    // A late outbox collision must roll back both the approval and the business write.
    const collision = fresh + '-0000';
    await db.outboxMessage.create({ data: { id: collision, topic: 'test', tenantId, payload: {} } });
    expect((await decide(fresh, 'approve', reviewer)).statusCode).toBe(500);
    expect(await db.pendingChange.findUnique({ where: { id: fresh } })).toMatchObject({ status: 'PENDING' });
    expect(await db.account.findUnique({ where: { id: recordId } })).toMatchObject({ name: 'Concurrent edit' });
    await db.outboxMessage.delete({ where: { id: collision } });
    const results = await Promise.all([decide(fresh, 'approve', reviewer), decide(fresh, 'reject', reviewer)]);
    expect(results.map(r => r.statusCode).sort()).toEqual([200,409]);
    const won = results[0]!.statusCode === 200;
    expect(await db.pendingChange.findUnique({ where: { id: fresh } })).toMatchObject({
      status: won ? 'APPROVED' : 'REJECTED',
    });
    expect(await db.account.findUnique({ where: { id: recordId } })).toMatchObject({
      name: won ? 'After' : 'Concurrent edit',
    });
    if (!won) {
      const retry = await submit(false, changed.updatedAt);
      expect((await decide(retry.json().pendingChangeId, 'approve', reviewer)).statusCode).toBe(200);
    }
    expect(publish).not.toHaveBeenCalled();
    expect(await db.outboxMessage.findMany({ where: { tenantId, aggregateId: recordId } }))
      .toEqual([expect.objectContaining({ eventType: 'account.updated', status: 'PENDING' })]);
    const legacy = await db.pendingChange.create({ data: {
      tenantId, module: 'account', recordId, submittedById: ownerId, changes: { name: 'Old draft' },
    } });
    expect((await decide(legacy.id, 'approve', reviewer)).statusCode).toBe(412);
    expect((await decide(legacy.id, 'reject', reviewer)).statusCode).toBe(200);
    expect(await db.account.findUnique({ where: { id: recordId } })).toMatchObject({ name: 'After' });
    const createdAt = new Date(5000);
    await db.pendingChange.createMany({ data: Array.from({ length: 201 }, () => ({
      tenantId, recordId, module: 'account', submittedById: ownerId, changes: { name: 'Test' }, createdAt,
    })) });
    const first = (await list({ actor: reviewer })).json();
    expect(first.data).toHaveLength(200);
    const second = await app.inject({
      method: 'GET', url: '/api/v1/review/pending?before=' + first.nextCursor, headers: { actor: reviewer },
    });
    expect(second.json().data).toHaveLength(1);
    expect(second.json().nextCursor).toBeNull();
    expect(new Set([...first.data, ...second.json().data].map(row => row.id)).size).toBe(201);
  } finally {
    directory.mockRestore();
    await app.close();
    await db.pendingChange.deleteMany({ where: { tenantId } });
    await db.fieldPermission.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.reviewProcessConfig.deleteMany({ where: { tenantId } });
    await db.fieldChangeLog.deleteMany({ where: { tenantId } });
    await db.account.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 20000);
