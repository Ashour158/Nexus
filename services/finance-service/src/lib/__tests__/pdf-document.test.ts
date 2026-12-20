import { describe, expect, it } from 'vitest';
import { PdfWriter, escapePdfText, fitText, textWidth, wrapText } from '../pdf/writer.js';
import { renderRevenueDocumentPdf, assertDocumentBalances, type RevenueDocumentModel } from '../pdf/revenue-document.js';
import { invoiceDocumentModel, quoteDocumentModel } from '../pdf/from-records.js';

/**
 * The PDF path is the one a customer actually sees, so it gets checked rather
 * than assumed: the bytes must be a well-formed PDF (header, page tree, xref,
 * trailer), the text must be extractable, and a document whose numbers do not
 * add up must refuse to render at all.
 */

/** Pull every literal string out of the content streams — enough to assert text. */
function extractText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const matches = raw.match(/\((?:\\.|[^\\()])*\)\s*Tj/g) ?? [];
  return matches
    .map((chunk) => chunk.replace(/\s*Tj$/, '').slice(1, -1))
    .map((chunk) => chunk.replace(/\\([\\()])/g, '$1'))
    .join('\n');
}

function pageCount(pdf: Buffer): number {
  const match = pdf.toString('latin1').match(/\/Type \/Pages \/Count (\d+)/);
  return match ? Number(match[1]) : 0;
}

function expectValidPdf(pdf: Buffer): void {
  const raw = pdf.toString('latin1');
  expect(raw.startsWith('%PDF-1.4')).toBe(true);
  expect(raw).toContain('/Type /Catalog');
  expect(raw).toContain('/Type /Pages');
  expect(raw).toContain('/Type /Page ');
  expect(raw).toContain('trailer');
  expect(raw.trimEnd().endsWith('%%EOF')).toBe(true);

  // startxref must point at the actual xref table.
  const startxref = Number(raw.match(/startxref\s+(\d+)/)?.[1]);
  expect(Number.isFinite(startxref)).toBe(true);
  expect(raw.slice(startxref, startxref + 4)).toBe('xref');

  // Every object the xref lists must exist at the offset it claims.
  const xrefBody = raw.slice(startxref).split('\n').slice(2);
  const offsets = xrefBody
    .filter((line) => /^\d{10} \d{5} [nf] $/.test(line))
    .map((line) => Number(line.slice(0, 10)));
  expect(offsets.length).toBeGreaterThan(4);
  offsets.forEach((offset, index) => {
    if (index === 0) return; // the free-list head
    expect(raw.slice(offset, offset + 20)).toMatch(/^\d+ 0 obj/);
  });
}

const SELLER = {
  name: 'Nexus Demo Trading LLC',
  addressLines: ['14 Corniche El Nil, Cairo', 'Egypt'],
  taxId: 'EG-100-200-300',
  email: 'billing@nexus.example',
};
const BUYER = {
  name: 'Delta Logistics SAE',
  addressLines: ['9 Giza St, Giza', 'Egypt'],
  taxId: 'EG-999-888-777',
  email: 'ap@delta.example',
};

function invoiceModel(overrides: Partial<RevenueDocumentModel> = {}): RevenueDocumentModel {
  return {
    kind: 'INVOICE',
    number: 'INV-2026-000042',
    status: 'SENT',
    currency: 'EGP',
    issueDate: '2026-12-10',
    dueDate: '2027-01-09',
    seller: SELLER,
    buyer: BUYER,
    lines: [
      { description: 'Implementation retainer', quantity: 2, unitPrice: 4500, taxPercent: 14, total: 9000 },
      { description: 'Priority support (annual)', quantity: 1, unitPrice: 1200, discountPercent: 10, taxPercent: 14, total: 1080 },
      { description: 'Onsite training day', quantity: 3, unitPrice: 950, taxPercent: 14, total: 2850 },
    ],
    subtotal: 12930,
    discountTotal: 120,
    taxTotal: 1792.2,
    total: 14602.2,
    taxBreakdown: [{ name: 'VAT', rate: 14, amount: 1792.2 }],
    notes: 'Payment by bank transfer, quoting the invoice number.',
    terms: 'Net 30. Late payments accrue 2% monthly interest.',
    ...overrides,
  };
}

describe('PdfWriter', () => {
  it('emits a well-formed single-page PDF', () => {
    const writer = new PdfWriter({ meta: { title: 'Test' } });
    writer.addPage();
    writer.text(50, 50, 'Hello invoice', { size: 12 });
    expectValidPdf(writer.build());
  });

  it('numbers pages and keeps one page object per page', () => {
    const writer = new PdfWriter();
    writer.addPage();
    writer.text(50, 50, 'page one');
    writer.addPage();
    writer.text(50, 50, 'page two');
    const pdf = writer.build();
    expect(pageCount(pdf)).toBe(2);
    expect(extractText(pdf)).toContain('page two');
    expectValidPdf(pdf);
  });

  it('draws on a specific page when asked (footers after the fact)', () => {
    const writer = new PdfWriter();
    writer.addPage();
    writer.text(50, 50, 'first');
    writer.addPage();
    writer.text(50, 50, 'second');
    writer.setPage(0);
    writer.text(50, 700, 'FOOTER-ON-PAGE-1');
    const text = extractText(writer.build());
    expect(text.indexOf('FOOTER-ON-PAGE-1')).toBeGreaterThanOrEqual(0);
  });

  it('escapes parentheses and backslashes instead of corrupting the stream', () => {
    const writer = new PdfWriter();
    writer.addPage();
    writer.text(50, 50, 'Client (A) \\ B');
    const pdf = writer.build();
    expectValidPdf(pdf);
    expect(extractText(pdf)).toBe('Client (A) \\ B');
  });

  it('replaces characters outside the printable range', () => {
    expect(escapePdfText('caf\u00e9 \u2014 ok')).toBe('caf? - ok');
    expect(escapePdfText('a\nb')).toBe('a b');
  });

  it('measures and wraps in a monospaced grid', () => {
    expect(textWidth('abcd', 10)).toBe(24);
    expect(fitText('abcdefgh', 30, 10)).toBe('abcd\u2026');
    const lines = wrapText('one two three four five', 60, 10);
    expect(lines).toEqual(['one two', 'three four', 'five']);
  });

  it('hard-breaks a token longer than the column', () => {
    expect(wrapText('AAAAAAAAAAAAAAAAAAAAAAAA', 60, 10)).toEqual([
      'AAAAAAAAAA',
      'AAAAAAAAAA',
      'AAAA',
    ]);
  });
});

describe('invoice document', () => {
  it('renders a valid PDF with the invoice number, parties and totals', () => {
    const pdf = renderRevenueDocumentPdf(invoiceModel());
    expectValidPdf(pdf);
    const text = extractText(pdf);
    expect(text).toContain('INVOICE');
    expect(text).toContain('INV-2026-000042');
    expect(text).toContain('Delta Logistics SAE');
    expect(text).toContain('EGP 14,602.20');
    expect(text).toContain('VAT (14%)');
    expect(text).toContain('Page 1 of 1');
  });

  it('prints a tax breakdown line per rate instead of one lumped figure', () => {
    const pdf = renderRevenueDocumentPdf(
      invoiceModel({
        taxBreakdown: [
          { name: 'VAT', rate: 14, amount: 1700 },
          { name: 'VAT', rate: 5, amount: 92.2 },
        ],
        taxTotal: 1792.2,
      })
    );
    const text = extractText(pdf);
    expect(text).toContain('VAT (14%)');
    expect(text).toContain('VAT (5%)');
  });

  it('paginates a long invoice and repeats the table header', () => {
    const lines = Array.from({ length: 70 }, (_, i) => ({
      description: 'Line item number ' + (i + 1) + ' with a reasonably long description that wraps',
      quantity: 1,
      unitPrice: 10,
      taxPercent: 14,
      total: 10,
    }));
    const pdf = renderRevenueDocumentPdf(
      invoiceModel({
        lines,
        subtotal: 700,
        discountTotal: 0,
        taxTotal: 98,
        total: 798,
      })
    );
    expectValidPdf(pdf);
    expect(pageCount(pdf)).toBeGreaterThan(1);
    const text = extractText(pdf);
    expect(text).toContain('Page 1 of');
    expect(text).toContain('(continued)');
    expect(text).toContain('Line item number 70');
  });

  it('prints the draft notice so an unissued invoice cannot pass for a real one', () => {
    const pdf = renderRevenueDocumentPdf(invoiceModel({ status: 'DRAFT', notice: 'DRAFT - not yet issued to the customer.' }));
    expect(extractText(pdf)).toContain('DRAFT - not yet issued');
  });

  it('refuses to render a document whose numbers do not add up', () => {
    expect(() =>
      renderRevenueDocumentPdf(invoiceModel({ total: 14000 }))
    ).toThrow(/does not balance/);
  });

  it('shows amount paid and amount due', () => {
    const pdf = renderRevenueDocumentPdf(
      invoiceModel({ amountPaid: 4602.2, amountDue: 10000 })
    );
    const text = extractText(pdf);
    expect(text).toContain('Amount paid');
    expect(text).toContain('EGP 4,602.20');
    expect(text).toContain('Amount due');
    expect(text).toContain('EGP 10,000.00');
  });
});

describe('mapping stored rows', () => {
  it('uses the invoice issue time and derives the amount due from payments', () => {
    const model = invoiceDocumentModel(
      {
        invoiceNumber: 'INV-2026-000043',
        status: 'PARTIAL',
        currency: 'EGP',
        subtotal: '1000.00',
        discountAmount: '0.00',
        taxAmount: '140.00',
        total: '1140.00',
        paidAmount: '140.00',
        dueDate: new Date('2027-01-09T00:00:00Z'),
        notes: null,
        lineItems: [{ description: 'Consulting', quantity: 1, unitPrice: 1000, taxPercent: 14, total: 1000 }],
        createdAt: new Date('2026-11-10T00:00:00Z'),
        issuedAt: new Date('2026-12-10T00:00:00Z'),
      },
      { seller: SELLER, buyer: BUYER }
    );
    expect(model.amountPaid).toBe(140);
    expect(model.amountDue).toBe(1000);
    expect(model.issueDate).toBe('2026-12-10');
    expect(model.lines[0]?.description).toBe('Consulting');
  });

  it('marks a quote awaiting approval instead of printing it as issued', () => {
    const model = quoteDocumentModel(
      {
        quoteNumber: 'Q-2026-0007',
        status: 'PENDING_APPROVAL',
        currency: 'EGP',
        subtotal: '10000.00',
        discountAmount: '500.00',
        taxAmount: '1330.00',
        total: '10830.00',
        approvalRequired: true,
        approvalStatus: 'PENDING',
        lineItems: [{ description: 'Platform licence', quantity: 1, unitPrice: 10000, total: 9500 }],
      },
      { seller: SELLER, buyer: BUYER }
    );
    expect(model.notice).toContain('AWAITING INTERNAL APPROVAL');
    expect(model.kind).toBe('QUOTE');
  });

  it('rejects a stored row whose totals disagree', () => {
    expect(() =>
      quoteDocumentModel(
        {
          quoteNumber: 'Q-1',
          status: 'DRAFT',
          currency: 'EGP',
          subtotal: '100',
          discountAmount: '0',
          taxAmount: '14',
          total: '999',
          lineItems: [],
        },
        { seller: SELLER, buyer: BUYER }
      )
    ).toThrow(/does not balance/);
  });

  it('keeps assertDocumentBalances tolerant of a missing discount', () => {
    expect(() =>
      assertDocumentBalances({
        kind: 'QUOTE',
        number: 'Q-2',
        status: 'DRAFT',
        currency: 'EGP',
        issueDate: '2026-12-10',
        seller: SELLER,
        buyer: BUYER,
        lines: [],
        subtotal: 100,
        taxTotal: 14,
        total: 114,
      })
    ).not.toThrow();
  });
});
