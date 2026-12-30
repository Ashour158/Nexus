import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { globalErrorHandler, ROLE_PERMISSIONS } from '@nexus/service-utils';
import { registerQuotesRoutes } from './quotes.routes.js';
import { registerQuoteDocumentRoutes } from './quote-documents.routes.js';
import { registerRevenueDocumentRoutes } from './revenue-documents.routes.js';
import { registerCpqTransitionRoutes } from './cpq-transitions.routes.js';
import { registerScheduleRoutes } from './schedules.routes.js';

const peer = 'c00000000000000000000001';
const own = 'c00000000000000000000002';
const rows = [
  { id: 'mine', ownerId: own, tenantId: 't' }, { id: 'theirs', ownerId: peer, tenantId: 't' },
  { id: 'outside', ownerId: own, tenantId: 'another' },
];

async function fixture(permissions: string[], sub = own) {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    req.user = { tenantId: 't', sub, permissions } as never;
  });
  type Filter = { id?: string; tenantId: string; ownerId?: string | { in: string[] }; AND?: { ownerId: { in: string[] } } };
  const filter = ({ where }: { where: Filter }) => rows.filter(row =>
    row.tenantId === where.tenantId && (!where.id || where.id === row.id) &&
    (!where.ownerId || (typeof where.ownerId === 'string' ? where.ownerId === row.ownerId : where.ownerId.in.includes(row.ownerId))) &&
    (!where.AND || where.AND.ownerId.in.includes(row.ownerId)));
  const db = {
    quote: { findFirst: vi.fn(args => filter(args)[0]), findMany: vi.fn(filter), count: vi.fn(args => filter(args).length) },
    quoteDocument: { findFirst: vi.fn().mockResolvedValue(null) },
    quoteESignEnvelope: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  for (const register of [registerQuotesRoutes, registerQuoteDocumentRoutes, registerRevenueDocumentRoutes, registerCpqTransitionRoutes]) {
    await register(app, db as never, {} as never);
  }
  await registerScheduleRoutes(app, db as never);
  return { app, db };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('seller quote scope', () => {
  it('limits active, archived, deal and filtered totals and rejects peer actions', async () => {
    const { app, db } = await fixture(ROLE_PERMISSIONS.SALES_REP);
    try {
      for (const path of ['quotes', 'quotes/archived', 'deals/' + own + '/quotes']) {
        const res = await app.inject({ url: '/api/v1/' + path });
        expect(res.json().data, path).toMatchObject({ total: 1, data: [rows[0]] });
      }
      expect((await app.inject({ url: '/api/v1/quotes?ownerId=' + peer })).json().data.total).toBe(0);
      for (const path of ['quotes/outside', 'quotes/theirs', 'quotes/theirs/actions', 'quotes/theirs/versions',
        'quotes/theirs/payment-schedule', 'quotes/theirs/document.pdf', 'quotes/theirs/documents',
        'quotes/theirs/esign', 'quote-documents/doc/download']) {
        expect((await app.inject({ url: '/api/v1/' + path })).statusCode, path).toBe(404);
      }
      expect(db.quoteDocument.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { tenantId: 't', id: 'doc', quote: { tenantId: 't', ownerId: { in: [own] } } },
      }));
      for (const action of ['send', 'duplicate', 'restore', 'submit-for-approval', 'render']) {
        const res = await app.inject({ method: 'POST', url: '/api/v1/quotes/theirs/' + action, payload: {} });
        expect(res.statusCode, action).toBe(404);
      }
      for (const action of ['SEND_TO_CUSTOMER', 'REQUEST_SIGNATURE', 'CONVERT_TO_ORDER', 'SUBMIT_FOR_APPROVAL']) {
        const res = await app.inject({ method: 'POST', url: '/api/v1/cpq/transitions',
          payload: { entity: 'quote', action, entityId: 'theirs', idempotencyKey: 'test' } });
        expect(res.statusCode, action).toBe(404);
      }
      const sign = await app.inject({ method: 'POST', url: '/api/v1/cpq/transitions', payload: {
        entity: 'quote', action: 'MARK_SIGNED', entityId: 'mine', idempotencyKey: 'test', payload: { envelopeId: 'peer' },
      } });
      expect(sign.json().error.message).toContain('Buyer portal approval');
      expect(db.quoteESignEnvelope.findFirst).not.toHaveBeenCalled();
      const create = await app.inject({ method: 'POST', url: '/api/v1/quotes',
        payload: { accountId: own, dealId: own, ownerId: peer, name: 'Wrong owner', items: [{ productId: own, quantity: 1 }] } });
      expect(create.statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it('limits approval to covered sellers and marks hierarchy failures for managers', async () => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: [
      { tenantId: 't', userId: peer },
    ] })));
    const { app } = await fixture(ROLE_PERMISSIONS.SALES_MANAGER);
    try {
      const data = (await app.inject({ url: '/api/v1/quotes' })).json().data;
      expect(data.total).toBe(2);
      expect(data.hierarchyUnavailable).toBeUndefined();
      vi.stubEnv('INTERNAL_SERVICE_TOKEN', '');
      expect((await app.inject({ url: '/api/v1/quotes' })).json().data).toMatchObject({ total: 1, hierarchyUnavailable: true });
      expect((await app.inject({ method: 'POST', url: '/api/v1/quotes/theirs/approve' })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it('retains tenant-wide Finance desk reads without admitting another tenant', async () => {
    const { app } = await fixture(ROLE_PERMISSIONS.FINANCE);
    try {
      expect((await app.inject({ url: '/api/v1/quotes' })).json().data.total).toBe(2);
      expect((await app.inject({ url: '/api/v1/quotes/outside' })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});

it('does not extend imported seller identity support to delegated owners', async () => {
  const { app } = await fixture(ROLE_PERMISSIONS.SALES_REP, 'crm-sales_rep');
  try {
    for (const ownerId of ['crm-another_rep', '../invalid', '']) {
      const result = await app.inject({ method: 'POST', url: '/api/v1/quotes',
        payload: { accountId: own, dealId: own, ownerId, name: 'Wrong owner', items: [{ productId: own, quantity: 1 }] } });
      expect(result.statusCode).toBe(422);
    }
  } finally { await app.close(); }
});
