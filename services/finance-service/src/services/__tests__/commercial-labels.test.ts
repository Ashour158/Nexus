import { expect, it, vi } from 'vitest';
import { callInternalService } from '@nexus/service-utils';
import { invoiceLabels } from '../commercial-labels.js';
import { createContractsService } from '../contracts.service.js';
import { createQuotesService, guardDealAcceptance } from '../quotes.service.js';
import { approvalLines } from '../quote-pricing.js';

vi.mock('@nexus/service-utils', async load => ({
  ...await load<typeof import('@nexus/service-utils')>(),
  callInternalService: vi.fn(async () => ({ data: { id: 'a', name: 'River' } })),
}));

it('resolves an invoice page inside the tenant, retaining buyer snapshots and exact balances', async () => {
  const salesOrder = { findMany: vi.fn().mockResolvedValue([{ id: 'order', orderNumber: 'SO-1' }]) };
  const legalEntity = { findMany: vi.fn().mockResolvedValue([{ id: 'e', legalName: 'Issuer', isDefault: true }]) };
  const rows = await invoiceLabels({ salesOrder, legalEntity } as never, 't', [
    { accountId: 'a', orderId: 'order', outstandingAmount: '1500.00' }, { accountId: 'a' },
    { accountId: 'b' }, { accountId: 'a', customFields: { buyer: { name: 'Prior' } } },
  ]);
  expect(rows[0]).toMatchObject({ accountName: 'River', orderNumber: 'SO-1', issuerName: 'Issuer', outstandingAmount: '1500.00' });
  expect(rows[2]?.accountName).toBeNull();
  expect(rows[3]?.accountName).toBe('Prior');
  expect(callInternalService).toHaveBeenCalledTimes(2);
  expect(salesOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 't', id: { in: ['order'] } } }));
});

it('declines reversed contract dates on creation and on a single-field change', async () => {
  const startDate = '2026-03-12T00:00:00Z', endDate = '2026-02-12T00:00:00Z';
  const service = createContractsService({ contract: { findFirst: async () => ({ startDate: new Date(startDate) }) } } as never);
  await expect(service.createContract('t', { startDate, endDate } as never)).rejects.toThrow(/end date/);
  await expect(service.updateContract('t', 'one', { endDate } as never)).rejects.toThrow(/end date/);
});

it('retires open sibling offers under the deal lock and leaves other tenants and drafts alone', async () => {
  const quote = { findFirst: vi.fn().mockResolvedValue(null), updateMany: vi.fn() };
  await guardDealAcceptance({ quote, $queryRaw: vi.fn() } as never, { tenantId: 't', id: 'won', dealId: 'd' } as never);
  expect(quote.updateMany).toHaveBeenCalledWith({
    where: { tenantId: 't', dealId: 'd', id: { not: 'won' }, status: { in: ['SENT', 'VIEWED'] }, archivedAt: null },
    data: { status: 'SUPERSEDED', version: { increment: 1 } },
  });
});

it('limits approval snapshots to customer-facing line prices', () => {
  expect(approvalLines([{ productName: 'Seat', quantity: 5, listPrice: 20, lineTotal: 90, cost: 7, sku: 'private' }]))
    .toEqual([{ name: 'Seat', quantity: '5', unitPrice: '20', total: '90' }]);
});

it('projects historical losing offers without exposing the winning quote', async () => {
  const row = { id: 'alt', tenantId: 't', dealId: 'd', status: 'VIEWED' };
  const quote = { findFirst: async () => row, findMany: async () => [{ dealId: 'd', id: 'other' }] };
  const service = createQuotesService({ quote } as never, {} as never);
  expect(await service.getQuoteById('t', 'alt')).toEqual({ ...row, status: 'SUPERSEDED' });
});
