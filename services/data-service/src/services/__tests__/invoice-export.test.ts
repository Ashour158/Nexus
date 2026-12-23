import { afterEach, expect, it, vi } from 'vitest';
import { createExportService } from '../export.service.js';

afterEach(() => vi.unstubAllGlobals());

it('exports the ledger balance rather than silently dropping credits and discounts', async () => {
  const row = { id: 'i', accountName: 'River', orderNumber: 'SO-3', discountAmount: '300.00', total: '2250.50',
    paidAmount: '500.00', creditedAmount: '250.50', outstandingAmount: '1500.00' };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: { data: [row], total: 1, totalPages: 1 } })));
  const service = createExportService({} as never);
  const csv = await service.exportCsv('tenant', 'invoices', undefined, undefined, 'Bearer test');
  const [header, values] = csv.replaceAll('"', '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const fields = header!.split(',');
  for (const [key, value] of Object.entries(row)) expect(values!.split(',')[fields.indexOf(key)]).toBe(value);
});
