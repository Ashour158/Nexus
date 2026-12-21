import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createQuotesService, evaluateQuotePricing } from '../services/quotes.service.js';
import { registerQuoteTemplateRoutes } from '../routes/quote-templates.routes.js';
import { currentPolicy } from '../services/quote-pricing.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
it.skipIf(!url)('routes the same tiers, net margin and policy as preview after PostgreSQL rounding', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
      !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname)) {
    throw new Error('Expected loopback test database');
  }
  const tenantId = randomUUID(), where = { tenantId };
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const db = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as FinancePrisma;
  const received: unknown[] = [];
  const app = Fastify();
  const templates = Fastify();
  const outsider = randomUUID();
  const inject = (tenant: string, write: boolean, method: 'GET' | 'POST') =>
    runInTenantScope({ tenantId: tenant }, async () => templates.inject({
      method, url: '/api/v1/quote-templates',
      headers: { 'test-tenant': tenant, 'test-role': write ? 'editor' : 'reader' },
      ...(method === 'POST' && { payload: {
        tenantId: outsider, name: 'Annual plan', body: '<h1>{{quoteNumber}}</h1><p>{{terms}}</p>',
        variables: [{ key: 'terms', value: 'One year' }, { key: 'paymentTerms', value: 'NET_60' }],
      } }),
    }));
  templates.addHook('preHandler', async request => {
    request.user = { tenantId: request.headers['test-tenant'], sub: 'owner', roles: [],
      permissions: ['quotes:read', ...(request.headers['test-role'] === 'editor' ? ['quotes:update'] : [])] } as never;
  });
  app.post('/api/v1/internal/approval/requests', async req => {
    expect(req.headers['x-tenant-id']).toBe(tenantId);
    expect(req.headers['x-service-token']).toBe('local-only');
    received.push(req.body);
    return { success: true, data: { id: 'review' } };
  });
  try {
    await registerQuoteTemplateRoutes(templates, db);
    expect((await inject(tenantId, false, 'POST')).statusCode).toBe(403);
    const uploaded = await inject(tenantId, true, 'POST');
    expect(uploaded.statusCode).toBe(201);
    const template = uploaded.json().data;
    expect(template).toMatchObject({ tenantId, status: 'ACTIVE', contentType: 'text/html' });
    expect((await inject(tenantId, false, 'GET')).json().data).toEqual([template]);
    expect((await inject(outsider, false, 'GET')).json().data).toEqual([]);
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'local-only');
    vi.stubEnv('APPROVAL_SERVICE_URL', await app.listen({ host: '127.0.0.1', port: 0 }));
    await runInTenantScope({ tenantId }, async () => {
      const quotes = createQuotesService(db, {} as never);
      await db.quoteApprovalTier.create({ data: {
        tenantId, level: 1, name: 'Amount', minAmount: 100, approverRole: 'manager',
      } });
      const matrix = await db.approvalMatrixRule.create({ data: {
        tenantId, name: 'Margin', condition: { marginPctLt: 20 }, approverRole: 'director',
      } });
      const items = [{ productId: 'sku', quantity: 1, manualOverridePrice: 110 }];
      const pricing = {
        items: [{ productId: 'sku', productName: 'Service', quantity: 1, listPrice: 100, unitPrice: 100,
          discountPercent: 0, discountAmount: 0, taxAmount: 0, taxPercent: 0, total: 100 }],
        approvalRequired: false, approvalReasons: [], marginTotal: 19.991,
      };
      const preview = await evaluateQuotePricing(db, tenantId, 'USD', pricing as never, items);
      const { policyVersion, metrics, requiredApprovers } = preview.policy;
      expect(requiredApprovers).toEqual(['manager', 'director']);
      expect(metrics.marginPct).toBe(19.99);
      const data = { templateId: template.id, dealId: 'deal', accountId: 'buyer', ownerId: 'owner', name: 'Parity', currency: 'USD', items,
        customFields: { priceReview: preview.priceReview, policyVersion } };
      await expect(quotes.createQuote(tenantId, { ...data, templateId: 'missing' } as never, pricing as never)).rejects.toThrow(/active quote template/);
      const quote = await quotes.createQuote(tenantId, data as never, pricing as never);
      expect(quote).toMatchObject({ terms: 'One year', paymentTerms: 'NET_60', templateId: template.id, status: 'PENDING_APPROVAL', approvalRequired: true, requiredApprovalLevel: 2,
        pricingBreakdown: { approvalRequestId: 'review', policyVersion, requiredApprovers, metrics } });
      expect(received).toMatchObject([{ recordId: quote.id, data: { quoteVersion: quote.version, policyVersion,
        requiredApprovers, requiredApprovalLevel: 2, ...metrics } }]);
      expect((await currentPolicy(db, tenantId, quote)).policyVersion).toBe(policyVersion);
      await quotes.supersedeQuote(tenantId, quote.id);
      const restored = await quotes.restoreQuote(tenantId, quote.id);
      expect(restored).toMatchObject({ status: 'DRAFT', approvalStatus: null, pricingBreakdown: { approvalRequestId: null } });
      await db.approvalMatrixRule.update({ where: { tenantId, id: matrix.id }, data: { approverRole: 'finance' } });
      await expect(currentPolicy(db, tenantId, restored)).rejects.toThrow(/changed/);
      await expect(quotes.createQuote(tenantId, data as never, pricing as never)).rejects.toThrow(/acknowledge|changed/);
      expect(received).toHaveLength(1);
    });
  } finally {
    await templates.close();
    await app.close();
    vi.unstubAllEnvs();
    await raw.outboxMessage.deleteMany({ where });
    await raw.quote.deleteMany({ where });
    await raw.quoteTemplate.deleteMany({ where: { tenantId: { in: [tenantId, outsider] } } });
    await raw.quoteNumberConfig.deleteMany({ where });
    await raw.approvalMatrixRule.deleteMany({ where });
    await raw.quoteApprovalTier.deleteMany({ where });
    await raw.$disconnect();
  }
}, 45000);
