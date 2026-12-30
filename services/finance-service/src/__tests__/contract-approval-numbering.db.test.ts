import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, globalErrorHandler, ROLE_PERMISSIONS, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { registerContractsRoutes } from '../routes/contracts.routes.js';
import { registerQuotesRoutes } from '../routes/quotes.routes.js';
import { createQuotesService } from '../services/quotes.service.js';
import { generateRenewal } from '../services/renewal-quotes.service.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
async function fixture(run: (db: FinancePrisma, tenantId: string) => Promise<void>) {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
      !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname)) {
    throw new Error('Expected isolated loopback database');
  }
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const db = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as FinancePrisma;
  const tenantId = randomUUID(), where = { tenantId };
  try {
    await runInTenantScope({ tenantId }, () => run(db, tenantId));
  } finally {
    try {
      await runInTenantScope({ tenantId }, async () => {
        await db.outboxMessage.deleteMany({ where });
        await db.cpqTransitionLedger.deleteMany({ where });
        await db.quoteRevision.deleteMany({ where });
        await db.quoteLine.deleteMany({ where });
        await db.quote.deleteMany({ where });
        await db.quoteNumberConfig.deleteMany({ where });
        await db.contract.deleteMany({ where });
        await db.documentSequence.deleteMany({ where });
      });
    } finally { await raw.$disconnect(); }
  }
}

it.skipIf(!url)('binds signing to the reviewed revision and authenticated directory identity under concurrent retries', () =>
  fixture(async (db, tenantId) => {
    const api = Fastify(), directory = Fastify();
    const token = randomUUID(), ownerId = 'staff-123';
    const actor = { tenantId, sub: 'maker-123', roles: ['ADMIN'], permissions: ROLE_PERMISSIONS.ADMIN! };
    api.setErrorHandler(globalErrorHandler);
    api.addHook('preHandler', async request => { request.user = actor as never; });
    directory.post('/api/v1/internal/statement-names', async request => {
      expect(request.headers['x-tenant-id']).toBe(tenantId);
      expect(request.headers['x-service-token']).toBe(token);
      const { ids } = request.body as { ids: string[] };
      return { success: true, data: ids.includes(ownerId) ? [{ id: ownerId }] : [] };
    });
    try {
      vi.stubEnv('AUTH_SERVICE_URL', await directory.listen({ host: '127.0.0.1', port: 0 }));
      vi.stubEnv('INTERNAL_SERVICE_TOKEN', token);
      await registerContractsRoutes(api, db);
      const path = '/api/v1/contracts';
      const draft = {
        accountId: 'c' + 'a'.repeat(24), name: 'Annual service', terms: 'Initial terms', totalValue: 100,
        lineItems: [{ description: 'Service', quantity: 1, unitPrice: 100 }], customFields: { importantClauses: '30 days’ notice' },
      };
      const create = (user: string) => api.inject({ method: 'POST', url: path, payload: { ...draft, ownerId: user } });
      expect((await create('outside-1')).statusCode).toBe(422);
      const result = await create(ownerId);
      expect(result.statusCode, result.body).toBe(201);
      const { id, version } = result.json().data;
      const route = path + '/' + id;
      const sign = (expectedVersion?: number) => api.inject({
        method: 'POST', url: route + '/sign', payload: { signedById: 'forged', expectedVersion },
      });
      expect((await sign(version)).statusCode).toBe(422);
      const edit = await api.inject({ method: 'PATCH', url: route, payload: {
        expectedVersion: version, totalValue: 250, terms: 'Revised terms',
        lineItems: [{ description: 'Service', quantity: 1, unitPrice: 250 }],
      } });
      expect(edit.statusCode, edit.body).toBe(200);
      const latest = edit.json().data.version;
      Object.assign(actor, { sub: 'rep-12345', roles: ['SALES_REP'], permissions: ROLE_PERMISSIONS.SALES_REP });
      expect((await sign(latest)).statusCode).toBe(403);
      Object.assign(actor, { sub: 'fin-12345', roles: ['FINANCE'], permissions: ROLE_PERMISSIONS.FINANCE });
      expect((await sign()).statusCode).toBe(422);
      expect((await sign(version)).statusCode).toBe(409);
      const events = () => db.outboxMessage.findMany({ where: { tenantId, eventType: 'contract.signed' } });
      expect(await events()).toHaveLength(0);
      const fresh = (await api.inject({ method: 'GET', url: route })).json().data;
      expect(fresh).toMatchObject({ status: 'DRAFT', ownerId, totalValue: '250', terms: 'Revised terms',
        lineItems: [{ unitPrice: 250 }], customFields: draft.customFields, version: latest });
      const attempts = await Promise.all([sign(fresh.version), sign(fresh.version)]);
      expect(attempts.map(response => response.statusCode).sort()).toEqual([200, 409]);
      expect((await sign(fresh.version)).statusCode).toBe(409);
      expect(await events()).toMatchObject([{ payload: { payload: { signedById: actor.sub, reviewedVersion: latest } } }]);
      expect(await db.contract.findFirst({ where: { tenantId, id } })).toMatchObject({
        status: 'ACTIVE', signedById: actor.sub, version: latest + 1,
      });
    } finally {
      vi.unstubAllEnvs();
      await directory.close();
      await api.close();
    }
  }), 30000);

it.skipIf(!url)('shares REN with ordinary quotes and skips archived, imported and rolled-back allocations', () =>
  fixture(async (db, tenantId) => {
    const api = Fastify();
    const actor = { tenantId, sub: 'super', roles: ['SUPER_ADMIN'], permissions: ['*'] };
    api.setErrorHandler(globalErrorHandler);
    api.addHook('preHandler', async request => { request.user = actor as never; });
    try {
      await registerQuotesRoutes(api, db, {} as never);
      const path = '/api/v1/quotes/config/numbering';
      const configure = (prefix: string, nextSequence: number) => api.inject({
        method: 'PUT', url: path, payload: { prefix, nextSequence, includeYear: true, resetYearly: true, padding: 6, separator: '-' },
      });
      const overview = () => api.inject({ method: 'GET', url: path });
      const quotes = createQuotesService(db, {} as never);
      const identity = { dealId: 'deal', accountId: 'account', ownerId: 'owner', name: 'Draft' };
      const data = { ...identity, currency: 'USD', items: [{ productId: 'sku', quantity: 1 }], customFields: {} };
      const pricing = { approvalRequired: false, approvalReasons: [], items: [{
        productId: 'sku', productName: 'Service', quantity: 1, listPrice: 100, unitPrice: 100,
        discountPercent: 0, discountAmount: 0, taxAmount: 0, taxPercent: 0, total: 100,
      }] };
      const issue = (extra = {}) => quotes.createQuote(tenantId, { ...data, ...extra } as never, pricing as never);
      const year = new Date().getUTCFullYear();
      const ren = 'REN-' + year + '-';
      expect((await configure('REN', 1)).statusCode).toBe(200);
      await expect(issue({ templateId: 'missing' })).rejects.toThrow(/active quote template/);
      await expect(issue({ rfqId: 'stale' })).rejects.toThrow();
      const original = await issue();
      expect(original.quoteNumber).toBe(ren + '000001');
      // Simulate a legacy tenant with an ordinary REN-...-000001 and no
      // renewal counter. Imported documents may be ahead of both counters.
      await db.documentSequence.deleteMany({ where: { tenantId, entity: 'renewal-quote' } });
      await db.quoteNumberConfig.update({ where: { tenantId }, data: { nextSequence: 1 } });
      const contract = await db.contract.create({ data: {
        tenantId, accountId: identity.accountId, ownerId: identity.ownerId, name: 'Service',
        renewalDealId: identity.dealId, contractNumber: 'C-1', totalValue: '100', status: 'ACTIVE',
        autoRenew: true, endDate: new Date(Date.now() + 7 * 86400000),
      } });
      const renew = (user = 'owner') => generateRenewal(db, tenantId, user, contract.id);
      const [first, second, ordinary] = await Promise.all([renew(), renew('settlement-worker'), issue()]);
      expect([first.quoteNumber, ordinary.quoteNumber].sort()).toEqual([ren + '000002', ren + '000003']);
      expect(second.id).toBe(first.id);
      expect((await renew()).id).toBe(first.id);
      expect(await db.quote.count({ where: { tenantId, renewalContractId: contract.id } })).toBe(1);
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'contract.renewing' } })).toBe(1);
      await db.documentSequence.updateMany({ where: { tenantId, entity: 'renewal-quote' }, data: { nextSequence: 10 } });
      expect((await overview()).json().data).toMatchObject({ nextSequence: 10, gaps: [{ first: 4, last: 9 }] });
      expect((await configure('REN', 8)).statusCode).toBe(409);
      expect((await issue()).quoteNumber).toBe(ren + '000010');

      const lab = 'LAB-' + year + '-';
      await db.quote.createMany({ data: [501, 502].map(value => ({
        ...identity, tenantId, quoteNumber: lab + '000' + value, archivedAt: value === 501 ? new Date() : null,
      })) });
      expect((await configure('LAB', 501)).statusCode).toBe(409);
      expect((await configure('LAB', 500)).statusCode).toBe(200);
      expect((await quotes.duplicateQuote(tenantId, original.id)).quoteNumber).toBe(lab + '000500');
      const report = await overview();
      expect(report.statusCode, report.body).toBe(200);
      expect(report.json().data).toMatchObject({ nextSequence: 503, gaps: [{ first: 1, last: 499 }] });
      const many = await Promise.all(Array.from({ length: 12 }, () => issue()));
      expect(many.map(q => q.quoteNumber).sort()).toEqual(Array.from({ length: 12 }, (_, i) => lab + '000' + (503 + i)));
      expect((await configure('LAB', 500)).statusCode).toBe(409);
      await db.quoteNumberConfig.update({ where: { tenantId }, data: { lastYear: year - 1 } });
      expect((await issue()).quoteNumber).toBe(lab + '000001');
    } finally { await api.close(); }
  }), 30000);
