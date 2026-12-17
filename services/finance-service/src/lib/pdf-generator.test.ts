import { describe, expect, it } from 'vitest';
import { buildInvoiceHTML } from './pdf-generator.js';

const invoice = {
  invoiceNumber: 'INV-101', issueDate: '2026-12-16', dueDate: '2026-12-31', currency: 'EGP',
  vendor: { name: 'Example', address: '' }, buyer: { name: 'ABC & Co', address: '' },
  lineItems: [{ description: '<img src="test">', qty: 2, unitPrice: 600, discount: 200, total: 1000 }],
  subtotal: 1200, discountAmount: 200, grandTotal: 1000, taxBreakdown: [], totalTax: 0,
};

describe('customer invoice', () => {
  it('prints the gross, discount, paid amount and remaining balance in invoice currency', () => {
    const html = buildInvoiceHTML({ ...invoice, paidAmount: 400, status: 'PARTIAL' });
    expect(html).toContain('EGP 1,200.00');
    expect(html).toContain('EGP 200.00');
    expect(html).toContain('EGP 400.00');
    expect(html).toContain('TOTAL DUE</td><td class="num">EGP 600.00');
    expect(html).not.toContain('<img');
    expect(html).toContain('ABC &amp; Co');
  });
  it('separates withholding and uncleared cheques from cash', () => {
    const html = buildInvoiceHTML({ ...invoice, status: 'PARTIAL', paidAmount: '100',
      withholdingAmount: '30.15', pendingChequeAmount: '269.85' });
    expect(html).toContain('Net payable</td><td class="num">EGP 969.85');
    expect(html).toContain('TOTAL DUE</td><td class="num">EGP 600.00');
  });
  it.each(['VOID', 'PAID'])('shows nothing due for %s', status => {
    expect(buildInvoiceHTML({ ...invoice, status })).toContain('TOTAL DUE</td><td class="num">EGP 0.00');
  });
});
