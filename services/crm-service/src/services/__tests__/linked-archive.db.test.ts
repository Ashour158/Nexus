import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { createAccountsService } from '../accounts.service.js';
import { createContactsService } from '../contacts.service.js';
import { createDealsService } from '../deals.service.js';
import { createRecycleService } from '../recycle.service.js';
import { registerAccountsRoutes } from '../../routes/accounts.routes.js';
import { registerCompaniesRoutes } from '../../routes/companies.routes.js';
import { fileRecycleItem } from '../../lib/internal-services.js';

vi.mock('../../lib/team-resolver.js', () => ({ resolveTeamMemberIds: async (id: string) => [id] }));
vi.mock('../../lib/internal-services.js', () => ({ fileRecycleItem: vi.fn().mockResolvedValue(undefined) }));

const url = process.env.QA_CRM_DATABASE_URL;
it.skipIf(!url)('protects linked archives during purge, independent restores and legacy account deletion', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/^\/qa_[a-z0-9_]+$/.test(target.pathname)) {
    throw new Error('Expected isolated QA database');
  }
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), ownerId = 'owner';
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  const user = { sub: ownerId, tenantId, roles: ['SUPER_ADMIN'], permissions: ['*'] };
  app.addHook('onRequest', async request => { Object.assign(request, { user }); });
  const publisher = { publish: vi.fn().mockResolvedValue(undefined) };
  const accounts = createAccountsService(db as never, publisher as never);
  const contacts = createContactsService(db as never, publisher as never);
  const deals = createDealsService(db as never, publisher as never);
  const recycle = createRecycleService({
    prisma: db as never, restorers: {
      accounts: accounts.restoreAccount, contacts: contacts.restoreContact, deals: deals.restoreDeal, leads: vi.fn(),
    },
  });
  const deletedAt = new Date('2020-01-01T00:00:00.000Z');
  const hold = new Date('2020-01-02T00:00:00.000Z');
  vi.stubEnv('RECYCLE_BIN_RETENTION_DAYS', '30');
  try {
    await registerAccountsRoutes(app, db as never, publisher as never);
    await registerCompaniesRoutes(app, db as never);
    const archive = (name: string, archiveHeldAt: Date | null = null) => db.account.create({
      data: { name, tenantId, ownerId, deletedAt, archiveHeldAt },
    });
    const linked = await archive('Linked');
    const eligible = await archive('Eligible');
    const held = await archive('Held', hold);
    const pipeline = await db.pipeline.create({
      data: { tenantId, name: 'QA', stages: { create: [{ tenantId, name: 'New', order: 0 }] } }, include: { stages: true },
    });
    const deal = await db.deal.create({ data: {
      tenantId, ownerId, accountId: linked.id, name: 'Dispute', amount: 1200,
      pipelineId: pipeline.id, stageId: pipeline.stages[0]!.id, deletedAt, archiveHeldAt: hold,
    } });
    await expect(recycle.hardDelete('accounts', tenantId, linked.id)).rejects.toThrow('dependencies');
    const result = await recycle.purge(tenantId, { olderThanDays: 30, module: 'accounts' });
    const counts = { purged: 1, skipped: 2, held: 1, linked: 1 };
    expect(result).toMatchObject({ ...counts, byModule: { accounts: counts } });
    expect(await db.account.count({ where: { tenantId, id: eligible.id } })).toBe(0);
    expect(await db.account.count({ where: { tenantId, id: { in: [held.id, linked.id] } } })).toBe(2);
    const restoreDeal = () => recycle.restore('deals', tenantId, deal.id, ownerId);
    await expect(restoreDeal()).rejects.toThrow('hold');
    await recycle.setHold('deals', tenantId, deal.id, ownerId, deletedAt, hold, 'Resolved dispute');
    await expect(restoreDeal()).rejects.toThrow('linked account');
    await expect(recycle.restore('accounts', tenantId, linked.id, 'other')).rejects.toThrow();
    await recycle.restore('accounts', tenantId, linked.id, ownerId);
    expect(await db.deal.findUnique({ where: { id: deal.id } })).toMatchObject({ deletedAt, archiveHeldAt: null });
    await restoreDeal();
    user.permissions = [];
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/companies/' + linked.id })).statusCode).toBe(403);
    user.permissions = ['*'];
    for (const path of ['accounts', 'companies']) {
      const res = await app.inject({ method: 'DELETE', url: '/api/v1/' + path + '/' + linked.id });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.body).toContain('open or won deals');
    }
    expect(fileRecycleItem).not.toHaveBeenCalled();
    const parent = await archive('Buyer');
    const contact = await db.contact.create({ data: {
      tenantId, ownerId, accountId: parent.id, firstName: 'QA', lastName: 'Buyer', deletedAt, isActive: false,
    } });
    const restoreContact = () => recycle.restore('contacts', tenantId, contact.id, ownerId);
    await expect(restoreContact()).rejects.toThrow('linked account');
    await recycle.restore('accounts', tenantId, parent.id, ownerId);
    const writes = await Promise.allSettled([accounts.deleteAccount(tenantId, parent.id), restoreContact()]);
    expect(writes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const record = await db.account.findUniqueOrThrow({ where: { id: parent.id }, include: { contacts: true } });
    expect(record.contacts[0]!.isActive).toBe(record.deletedAt === null);
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    await db.fieldChangeLog.deleteMany({ where: { tenantId } });
    await db.deal.deleteMany({ where: { tenantId } });
    await db.contact.deleteMany({ where: { tenantId } });
    await db.account.deleteMany({ where: { tenantId } });
    await db.pipeline.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 20_000);
