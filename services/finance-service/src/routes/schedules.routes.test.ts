import Fastify from 'fastify';
import { globalErrorHandler } from '@nexus/service-utils';
import { describe, expect, it, vi } from 'vitest';
import { registerScheduleRoutes } from './schedules.routes.js';

async function fixture(permissions: string[]) {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    req.user = { tenantId: 'workspace', sub: 'rep', permissions } as never;
  });
  const db = {
    $transaction: vi.fn(), paymentSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
    salesOrder: { findFirst: vi.fn() },
  };
  await registerScheduleRoutes(app, db as never);
  return { app, db };
}

describe('schedule authorization and validation', () => {
  it('rechecks owner scope after locking the document before initial schedule creation', async () => {
    const { app, db } = await fixture(['quotes:read', 'quotes:update', 'deals:read:own']);
    const tx = { $queryRaw: vi.fn(), quote: { findFirst: vi.fn() }, salesOrder: { findFirst: vi.fn() } };
    db.$transaction.mockImplementation(fn => fn(tx));
    try {
      for (const source of ['quotes', 'orders']) {
        const res = await app.inject({ method: 'POST', url: '/api/v1/' + source + '/q/payment-schedule',
          payload: { milestones: [{ label: 'Final', trigger: 'ON_DELIVERY', percentage: '100' }] } });
        expect(res.statusCode).toBe(404);
        const read = source === 'quotes' ? tx.quote.findFirst : tx.salesOrder.findFirst;
        expect(read).toHaveBeenCalledWith({ where: { tenantId: 'workspace', id: 'q', ownerId: { in: ['rep'] } } });
      }
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it('keeps service quote billing behind completion approval even on an active draft', async () => {
    const { app, db } = await fixture(['quotes:read', 'quotes:update']);
    const tx = {
      $queryRaw: vi.fn(),
      quote: { findFirst: vi.fn().mockResolvedValue({ id: 'q', status: 'DRAFT', pricingBreakdown: {} }) },
      serviceEstimate: { findFirst: vi.fn().mockResolvedValue({ ticketId: 'case-1' }) },
      paymentSchedule: { create: vi.fn() },
    };
    db.$transaction.mockImplementation(fn => fn(tx));
    try {
      const res = await app.inject({ method: 'POST', url: '/api/v1/quotes/q/payment-schedule',
        payload: { milestones: [{ label: 'Advance', trigger: 'ON_ACCEPTANCE', percentage: '100' }] } });
      expect(res.statusCode).toBe(422);
      expect(tx.serviceEstimate.findFirst).toHaveBeenCalledWith({ where: { tenantId: 'workspace', quoteId: 'q' } });
      expect(tx.paymentSchedule.create).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('does not add payment terms to quotes under review or no longer active', async () => {
    const { app, db } = await fixture(['quotes:read', 'quotes:update']);
    const tx = { $queryRaw: vi.fn(), quote: { findFirst: vi.fn() }, paymentSchedule: { create: vi.fn() } };
    db.$transaction.mockImplementation(fn => fn(tx));
    try {
      for (const overrides of [
        { status: 'PENDING_APPROVAL' }, { status: 'APPROVED' }, { archivedAt: new Date() },
        { sentAt: new Date() }, { supersededById: 'new' }, { acceptedAt: new Date() },
        { pricingBreakdown: { approvalRequestId: 'review' } }, { approvalStatus: 'APPROVED' },
      ]) {
        tx.quote.findFirst.mockResolvedValue({ status: 'DRAFT', pricingBreakdown: {}, ...overrides });
        const res = await app.inject({ method: 'POST', url: '/api/v1/quotes/q/payment-schedule',
          payload: { milestones: [{ label: 'Balance', percentage: '100', trigger: 'ON_DELIVERY' }] } });
        expect(res.statusCode).toBe(422);
      }
      expect(tx.paymentSchedule.create).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('scopes reads to the caller and denies every operation that requires write access', async () => {
    const { app, db } = await fixture(['quotes:read', 'contracts:read', 'invoices:read']);
    try {
      const url = '/api/v1/quotes/q/payment-schedule';
      const read = await app.inject({ method: 'GET', url });
      expect(read.json()).toEqual({ success: true, data: null });
      expect(db.paymentSchedule.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { tenantId: 'workspace', quoteId: 'q' },
      }));
      for (const path of ['quotes/q/payment-schedule', 'orders/o/payment-schedule',
        'orders/o/payment-schedule/run', 'contracts/c/renewal-terms', 'contracts/c/co-term', 'contracts/c/renewal-quote']) {
        const response = await app.inject({
          method: path.endsWith('terms') ? 'PATCH' : 'POST', url: '/api/v1/' + path, payload: {},
        });
        expect(response.statusCode, path).toBe(403);
      }
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.salesOrder.findFirst).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('requires both quote creation and contract editing for manual generation', async () => {
    for (const permission of ['contracts:update', 'quotes:create']) {
      const { app, db } = await fixture([permission]);
      try {
        const res = await app.inject({ method: 'POST', url: '/api/v1/contracts/c/renewal-quote', payload: {} });
        expect(res.statusCode).toBe(403);
        expect(db.$transaction).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });

  it('requires contract review, edit and creation plus quote access before a renewal handoff', async () => {
    const grants = ['quotes:read', 'contracts:update', 'contracts:read', 'contracts:create'];
    for (const missing of grants) {
      const { app, db } = await fixture(grants.filter(grant => grant !== missing));
      try {
        const res = await app.inject({ method: 'POST', url: '/api/v1/contracts/c/renewal-handoff', payload: {} });
        expect(res.statusCode).toBe(403);
        expect(db.$transaction).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });

  it('rejects supplied tenant fields and malformed amounts before opening a transaction', async () => {
    const { app, db } = await fixture(['quotes:update']);
    try {
      const row = { label: 'Deposit', percentage: '100', trigger: 'ON_ACCEPTANCE' };
      for (const payload of [{ tenantId: 'another', milestones: [row] },
        { milestones: [{ ...row, percentage: '1e2' }] }, { milestones: [] }]) {
        const res = await app.inject({ method: 'POST', url: '/api/v1/quotes/q/payment-schedule', payload });
        expect([400, 422]).toContain(res.statusCode);
      }
      expect(db.$transaction).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe('quote payment schedule revisions', () => {
  const url = '/api/v1/quotes/q/payment-schedule';
  const payload = { expectedVersion: 4, scheduleId: 'plan',
    milestones: [{ label: 'Final', trigger: 'ON_DELIVERY', amount: '12.345' }] };
  const quote = { tenantId: 'workspace', id: 'q', status: 'APPROVED', version: 4, currency: 'KWD',
    ownerId: 'rep', total: '12.345', subtotal: '12.345', taxAmount: '0', discountAmount: '0',
    pricingBreakdown: { approvedDecision: { approvedById: 'boss' } } };
  const plan = { id: 'plan', currency: 'KWD', total: '10', milestones: [
    { id: 'old', label: 'Deposit', amount: '10', trigger: 'ON_ACCEPTANCE' },
  ] };
  const patch = (app: Awaited<ReturnType<typeof fixture>>['app']) => app.inject({ method: 'PATCH', url, payload });
  async function setup() {
    const { app, db } = await fixture(['quotes:read', 'quotes:update', 'deals:read:own']);
    const tx = {
      quote: { findFirst: vi.fn().mockResolvedValue(quote), updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirstOrThrow: vi.fn().mockResolvedValue({ ...quote, version: 5, status: 'DRAFT' }) },
      paymentSchedule: { findFirst: vi.fn().mockResolvedValue(plan), update: vi.fn().mockResolvedValue({
        ...plan, total: quote.total, milestones: [{ ...payload.milestones[0], id: 'next' }],
      }) },
      salesOrder: { findFirst: vi.fn() }, invoice: { findFirst: vi.fn() }, quoteESignEnvelope: { findFirst: vi.fn() },
      paymentMilestone: { deleteMany: vi.fn() }, quoteRevision: { create: vi.fn() },
      cpqTransitionLedger: { create: vi.fn() }, outboxMessage: { create: vi.fn() },
    };
    db.$transaction.mockImplementation(fn => fn(tx));
    return { app, tx };
  }
  it('requires both grants and refuses caller-supplied scope or missing versions', async () => {
    for (const grants of [['quotes:read'], ['quotes:update'], ['quotes:read', 'quotes:update']]) {
      const { app, db } = await fixture(grants);
      try {
        if (grants.length === 1) expect((await patch(app)).statusCode).toBe(403);
        else for (const extra of [{ tenantId: 'other' }, { expectedVersion: undefined }]) {
          const response = await app.inject({ method: 'PATCH', url, payload: { ...payload, ...extra } });
          expect([400, 422]).toContain(response.statusCode);
        }
        expect(db.$transaction).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });
  it('replaces milestones, retires the previous approval, records both plans and rejects replay', async () => {
    const { app, tx } = await setup();
    try {
      expect((await patch(app)).statusCode).toBe(200);
      expect(tx.quote.findFirst).toHaveBeenCalledWith({ where: { tenantId: 'workspace', id: 'q', ownerId: { in: ['rep'] } } });
      expect(tx.quote.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ version: 4, tenantId: 'workspace' }),
        data: expect.objectContaining({ status: 'DRAFT', approvalRequired: true, version: { increment: 1 },
          pricingBreakdown: expect.objectContaining({ approvedDecision: null }) }),
      }));
      expect(tx.quoteRevision.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        version: 5, createdById: 'rep', snapshot: expect.objectContaining({
          previousSchedule: expect.objectContaining({ total: '10' }),
          paymentSchedule: expect.objectContaining({ total: '12.345' }),
        }),
      }) });
      tx.quote.findFirst.mockResolvedValue({ ...quote, version: 5 });
      expect((await patch(app)).statusCode).toBe(409);
      expect(tx.paymentMilestone.deleteMany).toHaveBeenCalledOnce();
      expect(tx.cpqTransitionLedger.create).toHaveBeenCalledOnce();
      expect(tx.outboxMessage.create).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });
  it('blocks out-of-scope, sent, ordered, billed, and concurrently modified quotes', async () => {
    const { app, tx } = await setup();
    try {
      tx.quote.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...quote, status: 'SENT' });
      tx.salesOrder.findFirst.mockResolvedValueOnce({ id: 'order' });
      tx.invoice.findFirst.mockResolvedValueOnce({ id: 'invoice' });
      tx.quote.updateMany.mockResolvedValueOnce({ count: 0 });
      expect((await patch(app)).statusCode).toBe(404);
      for (let i = 0; i < 3; i++) expect([400, 409, 422]).toContain((await patch(app)).statusCode);
      expect((await patch(app)).statusCode).toBe(409);
      expect(tx.paymentMilestone.deleteMany).not.toHaveBeenCalled();
      expect(tx.quoteRevision.create).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
