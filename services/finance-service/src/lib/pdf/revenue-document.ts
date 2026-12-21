import { formatMoney, roundMoney, toDecimal } from '../money.js';
import { PdfWriter, fitText, wrapText, type PdfRgb } from './writer.js';

/**
 * Quote / invoice / credit-note PDF layout.
 *
 * The renderer takes a plain document model — no Prisma row, no Fastify request —
 * so the same document can be produced from a REST route, from a queue worker, or
 * from the external API, and so it can be tested without either.
 *
 * Money is formatted from the already-rounded numbers the pricing engine and the
 * invoice service computed. The renderer never re-does arithmetic: a document
 * that disagrees with the ledger is worse than no document.
 */

export type RevenueDocumentKind = 'QUOTE' | 'INVOICE' | 'CREDIT_NOTE';

export interface DocumentParty {
  name: string;
  addressLines?: string[];
  taxId?: string;
  email?: string;
  phone?: string;
}

export interface DocumentLine {
  description: string;
  quantity: number;
  unitPrice: number;
  /** Percent, e.g. 5 for a 5% line discount. */
  discountPercent?: number;
  /** Percent, e.g. 14 for 14% VAT. */
  taxPercent?: number;
  /** Tax amount in document currency (already rounded). */
  taxAmount?: number;
  /** Net line total after discount, before tax. */
  total: number;
  sku?: string;
}

export interface DocumentTaxEntry {
  name: string;
  rate: number;
  amount: number;
}

export interface RevenueDocumentModel {
  kind: RevenueDocumentKind;
  number: string;
  status: string;
  currency: string;
  issueDate: string;
  dueDate?: string;
  validUntil?: string;
  reference?: string;
  seller: DocumentParty;
  buyer: DocumentParty;
  lines: DocumentLine[];
  subtotal: number;
  discountTotal?: number;
  taxTotal: number;
  total: number;
  amountPaid?: number;
  creditedAmount?: number;
  withholdingAmount?: number;
  amountDue?: number;
  taxBreakdown?: DocumentTaxEntry[];
  notes?: string;
  terms?: string;
  /**
   * Shown in a bordered box under the header. The services set this whenever the
   * document is not yet cleared for a customer — a quote awaiting discount
   * approval, an invoice that is still a draft. It is the visible half of the
   * "stops at the point a human would approve" rule.
   */
  notice?: string;
  /** Human who approved/sent it, printed for the audit trail. */
  issuedBy?: string;
}

const MARGIN = 48;
const RIGHT_EDGE = 547.28;

/**
 * Column geometry, laid out from the right edge so the money column always ends
 * exactly on the margin (a right-aligned total that overflows the page is the
 * classic PDF layout bug).
 */
const COLUMNS = {
  description: { left: MARGIN, width: 205 },
  quantity: { right: 261.28, width: 35 },
  unitPrice: { right: 342.28, width: 73 },
  discount: { right: 390.28, width: 40 },
  tax: { right: 443.28, width: 45 },
  amount: { right: RIGHT_EDGE, width: 96 },
};
const BODY_SIZE = 8.5;
const ROW_HEIGHT = 15;
const TABLE_HEADER_HEIGHT = 18;
const BOTTOM_LIMIT = 90;

const INK: PdfRgb = { r: 0.12, g: 0.15, b: 0.19 };
const MUTED: PdfRgb = { r: 0.42, g: 0.46, b: 0.52 };
const RULE: PdfRgb = { r: 0.8, g: 0.83, b: 0.86 };
const BAND: PdfRgb = { r: 0.95, g: 0.96, b: 0.97 };
const NOTICE_BG: PdfRgb = { r: 1, g: 0.97, b: 0.88 };

const TITLES: Record<RevenueDocumentKind, string> = {
  QUOTE: 'QUOTATION',
  INVOICE: 'INVOICE',
  CREDIT_NOTE: 'CREDIT NOTE',
};

function money(value: number, currency: string): string {
  return formatMoney(value, { symbol: currency, currency });
}

function percent(value: number | undefined): string {
  if (value === undefined || value === 0) return '-';
  return (Math.round(value * 100) / 100).toString() + '%';
}

export function renderRevenueDocumentPdf(model: RevenueDocumentModel): Buffer {
  // A document whose own numbers disagree must never reach a customer, so the
  // renderer refuses rather than printing a total the lines do not support.
  assertDocumentBalances(model);

  const writer = new PdfWriter({
    pageSize: 'A4',
    meta: {
      title: TITLES[model.kind] + ' ' + model.number,
      subject: TITLES[model.kind] + ' for ' + model.buyer.name,
      author: model.seller.name,
      creator: 'Nexus',
    },
  });

  writer.addPage();
  let y = MARGIN;

  // ── Header ────────────────────────────────────────────────────────────────
  writer.text(MARGIN, y + 12, fitText(model.seller.name, 260, 13), { font: 'bold', size: 13 });
  const sellerLines = [
    ...(model.seller.addressLines ?? []),
    ...(model.seller.taxId ? ['Tax ID: ' + model.seller.taxId] : []),
    ...(model.seller.email ? [model.seller.email] : []),
    ...(model.seller.phone ? [model.seller.phone] : []),
  ];
  let sellerY = y + 28;
  for (const line of sellerLines) {
    writer.text(MARGIN, sellerY, fitText(line, 260, BODY_SIZE), { size: BODY_SIZE });
    sellerY += 11;
  }

  writer.textRight(RIGHT_EDGE, y + 12, TITLES[model.kind], { font: 'bold', size: 18 });
  writer.textRight(RIGHT_EDGE, y + 28, model.number, { size: 10 });
  writer.textRight(RIGHT_EDGE, y + 40, 'Status: ' + model.status, { size: BODY_SIZE });
  writer.textRight(RIGHT_EDGE, y + 51, 'Currency: ' + model.currency, { size: BODY_SIZE });

  y = Math.max(sellerY, y + 62) + 6;
  writer.line(MARGIN, y, RIGHT_EDGE, y, { width: 0.8, color: RULE });
  y += 18;

  // ── Notice box (draft / awaiting approval) ────────────────────────────────
  if (model.notice) {
    const noticeLines = wrapText(model.notice, RIGHT_EDGE - MARGIN - 16, BODY_SIZE);
    const boxHeight = noticeLines.length * 11 + 12;
    writer.rect(MARGIN, y - 10, RIGHT_EDGE - MARGIN, boxHeight, {
      fill: NOTICE_BG,
      stroke: { r: 0.85, g: 0.7, b: 0.3 },
    });
    noticeLines.forEach((line, i) => {
      writer.text(MARGIN + 8, y + 2 + i * 11, line, { size: BODY_SIZE, font: 'bold' });
    });
    y += boxHeight + 8;
  }

  // ── Parties + meta ────────────────────────────────────────────────────────
  const metaStart = y;
  writer.text(MARGIN, y, 'BILL TO', { size: 7.5, font: 'bold' });
  let buyerY = y + 14;
  writer.text(MARGIN, buyerY, fitText(model.buyer.name, 240, 10), { size: 10, font: 'bold' });
  buyerY += 12;
  for (const line of model.buyer.addressLines ?? []) {
    writer.text(MARGIN, buyerY, fitText(line, 240, BODY_SIZE), { size: BODY_SIZE });
    buyerY += 11;
  }
  if (model.buyer.taxId) {
    writer.text(MARGIN, buyerY, 'Tax ID: ' + fitText(model.buyer.taxId, 220, BODY_SIZE), {
      size: BODY_SIZE,
    });
    buyerY += 11;
  }
  if (model.buyer.email) {
    writer.text(MARGIN, buyerY, fitText(model.buyer.email, 240, BODY_SIZE), { size: BODY_SIZE });
    buyerY += 11;
  }

  const metaRows: Array<[string, string]> = [['Issue date', model.issueDate]];
  if (model.dueDate) metaRows.push(['Due date', model.dueDate]);
  if (model.validUntil) metaRows.push(['Valid until', model.validUntil]);
  if (model.reference) metaRows.push(['Reference', model.reference]);
  if (model.issuedBy) metaRows.push(['Issued by', model.issuedBy]);

  let metaY = metaStart;
  for (const [label, value] of metaRows) {
    writer.text(RIGHT_EDGE - 220, metaY, label, { size: BODY_SIZE });
    writer.textRight(RIGHT_EDGE, metaY, fitText(value, 120, BODY_SIZE), { size: BODY_SIZE });
    metaY += 12;
  }

  y = Math.max(buyerY, metaY) + 12;

  // ── Line item table ───────────────────────────────────────────────────────
  const drawTableHeader = (atY: number): number => {
    writer.rect(MARGIN, atY - 10, RIGHT_EDGE - MARGIN, TABLE_HEADER_HEIGHT, { fill: BAND });
    writer.text(COLUMNS.description.left, atY, 'DESCRIPTION', { size: 7.5, font: 'bold' });
    writer.textRight(COLUMNS.quantity.right, atY, 'QTY', { size: 7.5, font: 'bold' });
    writer.textRight(COLUMNS.unitPrice.right, atY, 'UNIT PRICE', { size: 7.5, font: 'bold' });
    writer.textRight(COLUMNS.discount.right, atY, 'DISC', { size: 7.5, font: 'bold' });
    writer.textRight(COLUMNS.tax.right, atY, 'TAX', { size: 7.5, font: 'bold' });
    writer.textRight(COLUMNS.amount.right, atY, 'AMOUNT', { size: 7.5, font: 'bold' });
    return atY + 14;
  };

  y = drawTableHeader(y);

  const newPage = (): void => {
    writer.addPage();
    writer.text(MARGIN, MARGIN, TITLES[model.kind] + ' ' + model.number + ' (continued)', {
      size: 8,
      font: 'bold',
    });
    y = drawTableHeader(MARGIN + 22);
  };

  if (model.lines.length === 0) {
    writer.text(MARGIN, y, 'No line items.', { size: BODY_SIZE, font: 'bold' });
    y += ROW_HEIGHT;
  }

  for (const line of model.lines) {
    const descriptionWidth = COLUMNS.description.width;
    const descLines = wrapText(
      line.sku ? line.description + ' [' + line.sku + ']' : line.description,
      descriptionWidth,
      BODY_SIZE
    ).slice(0, 3);
    const rowHeight = Math.max(ROW_HEIGHT, descLines.length * 11 + 3);

    if (y + rowHeight > writer.pageHeight - BOTTOM_LIMIT) newPage();

    // Rule above the row, not through it: a separator drawn at the previous
    // baseline strikes through descenders and reads as a printing fault.
    writer.line(MARGIN, y - 6, RIGHT_EDGE, y - 6, { width: 0.4, color: RULE });

    descLines.forEach((text, i) => {
      writer.text(COLUMNS.description.left, y + i * 11, text, { size: BODY_SIZE });
    });
    writer.textRight(COLUMNS.quantity.right, y, String(line.quantity), { size: BODY_SIZE });
    writer.textRight(COLUMNS.unitPrice.right, y, money(line.unitPrice, model.currency), {
      size: BODY_SIZE,
    });
    writer.textRight(COLUMNS.discount.right, y, percent(line.discountPercent), {
      size: BODY_SIZE,
    });
    writer.textRight(COLUMNS.tax.right, y, percent(line.taxPercent), { size: BODY_SIZE });
    writer.textRight(COLUMNS.amount.right, y, money(line.total, model.currency), {
      size: BODY_SIZE,
    });

    y += rowHeight;
  }
  writer.line(MARGIN, y - 6, RIGHT_EDGE, y - 6, { width: 0.4, color: RULE });

  // ── Totals ────────────────────────────────────────────────────────────────
  const totalsRows: Array<{ label: string; value: string; bold?: boolean }> = [
    { label: 'Subtotal', value: money(model.subtotal, model.currency) },
  ];
  if (model.discountTotal !== undefined && model.discountTotal !== 0) {
    totalsRows.push({ label: 'Discount', value: '-' + money(model.discountTotal, model.currency) });
  }
  const breakdown =
    model.taxBreakdown && model.taxBreakdown.length > 0
      ? model.taxBreakdown.map((entry) => ({
          label: entry.name + ' (' + entry.rate + '%)',
          value: money(entry.amount, model.currency),
        }))
      : [{ label: 'Tax', value: money(model.taxTotal, model.currency) }];
  totalsRows.push(...breakdown);
  totalsRows.push({ label: 'Total', value: money(model.total, model.currency), bold: true });
  if (model.creditedAmount !== undefined) {
    totalsRows.push({ label: 'Credits', value: '-' + money(model.creditedAmount, model.currency) });
  }
  if (model.withholdingAmount !== undefined) {
    totalsRows.push({ label: 'Withholding tax', value: '-' + money(model.withholdingAmount, model.currency) });
  }
  if (model.amountPaid !== undefined) {
    totalsRows.push({ label: 'Amount paid', value: '-' + money(model.amountPaid, model.currency) });
  }
  if (model.amountDue !== undefined) {
    totalsRows.push({ label: 'Amount due', value: money(model.amountDue, model.currency), bold: true });
  }

  const totalsHeight = totalsRows.length * 14 + 16;
  if (y + totalsHeight > writer.pageHeight - BOTTOM_LIMIT) newPage();

  y += 12;
  const labelX = RIGHT_EDGE - 240;
  for (const row of totalsRows) {
    writer.text(labelX, y, row.label, {
      size: row.bold ? 9.5 : BODY_SIZE,
      font: row.bold ? 'bold' : 'regular',
    });
    writer.textRight(RIGHT_EDGE, y, row.value, {
      size: row.bold ? 9.5 : BODY_SIZE,
      font: row.bold ? 'bold' : 'regular',
    });
    y += 14;
  }
  writer.line(labelX, y - 6, RIGHT_EDGE, y - 6, { width: 0.6, color: RULE });

  // ── Notes and terms ───────────────────────────────────────────────────────
  const sections: Array<{ title: string; body: string }> = [];
  if (model.notes) sections.push({ title: 'NOTES', body: model.notes });
  if (model.terms) sections.push({ title: 'TERMS', body: model.terms });

  for (const section of sections) {
    const lines = wrapText(section.body, RIGHT_EDGE - MARGIN, BODY_SIZE);
    if (y + lines.length * 11 + 24 > writer.pageHeight - BOTTOM_LIMIT) newPage();
    y += 10;
    writer.text(MARGIN, y, section.title, { size: 7.5, font: 'bold' });
    y += 12;
    for (const line of lines) {
      writer.text(MARGIN, y, line, { size: BODY_SIZE });
      y += 11;
    }
  }

  // ── Footer on every page ──────────────────────────────────────────────────
  const totalPages = writer.pageCount;
  for (let index = 0; index < totalPages; index += 1) {
    writer.setPage(index);
    const footerY = writer.pageHeight - 42;
    writer.line(MARGIN, footerY, RIGHT_EDGE, footerY, { width: 0.4, color: RULE });
    writer.text(MARGIN, footerY + 14, fitText(model.seller.name + ' | ' + model.number, 300, 7.5), {
      size: 7.5,
    });
    writer.textRight(
      RIGHT_EDGE,
      footerY + 14,
      'Page ' + (index + 1) + ' of ' + totalPages,
      { size: 7.5 }
    );
  }

  return writer.build();
}

/** Convenience: totals that must agree with the document body. */
export function assertDocumentBalances(model: RevenueDocumentModel): void {
  const expected = roundMoney(
    toDecimal(model.subtotal).minus(toDecimal(model.discountTotal ?? 0)).plus(toDecimal(model.taxTotal)), model.currency
  );
  if (!expected.eq(roundMoney(model.total, model.currency))) {
    throw new Error(
      'Document ' +
        model.number +
        ' does not balance: subtotal - discount + tax = ' +
        expected.toString() +
        ' but total is ' +
        roundMoney(model.total, model.currency).toString()
    );
  }
}

export { INK, MUTED };
