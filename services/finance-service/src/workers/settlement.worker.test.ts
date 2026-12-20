import { describe, expect, it, vi } from 'vitest';
import { sweepOverdue } from './settlement.worker.js';

describe('AR downtime recovery', () => {
  it('rechecks each locked balance, ignores settled invoices and emits once across rescans', async () => {
    const dueDate = new Date('2026-01-01');
    const now = new Date('2026-02-01');
    const rows = [
      { id: 'a', tenantId: 't', accountId: 'buyer', status: 'PARTIAL', dueDate, total: 12, paidAmount: 2, currency: 'USD' },
      { id: 'b', tenantId: 't', accountId: 'other', status: 'PAID', dueDate, total: 12, paidAmount: 12, currency: 'USD' },
    ];
    const create = vi.fn();
    const tx = {
      $queryRaw: vi.fn(),
      invoice: {
        findFirst: ({ where }: { where: { id: string } }) => structuredClone(rows.find(row => row.id === where.id)),
        update: vi.fn(({ data }) => Object.assign(rows[0]!, data)),
      },
      outboxMessage: { create },
    };
    const db = { invoice: { findMany: vi.fn(() => rows) },
      $transaction: (fn: (client: typeof tx) => Promise<void>) => fn(tx) };
    const log = { warn: vi.fn() };
    await sweepOverdue(db as never, 't', log, now);
    expect(rows[0]!.status).toBe('OVERDUE');
    rows[0]!.status = 'PARTIAL';
    await sweepOverdue(db as never, 't', log, now);
    expect(log.warn).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: 't', eventType: 'invoice.overdue',
      payload: expect.objectContaining({ invoiceId: 'a', outstandingAmount: '10.00' }) }) });
  });
});
