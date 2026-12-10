import { formatMoney } from '../money.js';
import { primaryLanguage, textDirection } from './document-locale.js';
import type { DocumentParty, RevenueDocumentModel } from './revenue-document.js';

/**
 * HTML rendering of a revenue document, for the browser path.
 *
 * The in-process writer prints fixed-pitch ASCII. This one is what a document
 * gets when it needs a real text engine: right-to-left layout, joined Arabic
 * script, and whatever the browser's fonts cover. document-service turns it into
 * a PDF with Chromium, so nothing here may reference a remote resource — no
 * stylesheet, no image URL, no webfont: Chromium would fetch it from inside the
 * private network.
 *
 * Labels come from a small dictionary keyed on the document language. A missing
 * language falls back to English labels with the right direction, which is
 * readable, unlike machine-translated accounting terms.
 */

type LabelKey =
  | 'QUOTE'
  | 'INVOICE'
  | 'CREDIT_NOTE'
  | 'description'
  | 'qty'
  | 'unitPrice'
  | 'discount'
  | 'tax'
  | 'amount'
  | 'subtotal'
  | 'discountTotal'
  | 'taxTotal'
  | 'total'
  | 'amountPaid'
  | 'amountDue'
  | 'billTo'
  | 'from'
  | 'date'
  | 'dueDate'
  | 'validUntil'
  | 'reference'
  | 'notes'
  | 'terms'
  | 'taxId'
  | 'status'
  | 'issuedBy'
  | 'page';

type Dictionary = Record<LabelKey, string>;

const EN: Dictionary = {
  QUOTE: 'QUOTATION',
  INVOICE: 'INVOICE',
  CREDIT_NOTE: 'CREDIT NOTE',
  description: 'Description',
  qty: 'Qty',
  unitPrice: 'Unit price',
  discount: 'Disc.',
  tax: 'Tax',
  amount: 'Amount',
  subtotal: 'Subtotal',
  discountTotal: 'Discount',
  taxTotal: 'Tax',
  total: 'Total',
  amountPaid: 'Paid',
  amountDue: 'Amount due',
  billTo: 'Bill to',
  from: 'From',
  date: 'Date',
  dueDate: 'Due date',
  validUntil: 'Valid until',
  reference: 'Reference',
  notes: 'Notes',
  terms: 'Terms',
  taxId: 'Tax ID',
  status: 'Status',
  issuedBy: 'Issued by',
  page: 'Page',
};

const AR: Dictionary = {
  QUOTE: 'عرض سعر',
  INVOICE: 'فاتورة',
  CREDIT_NOTE: 'إشعار دائن',
  description: 'الوصف',
  qty: 'الكمية',
  unitPrice: 'سعر الوحدة',
  discount: 'خصم',
  tax: 'ضريبة',
  amount: 'الإجمالي',
  subtotal: 'الإجمالي قبل الضريبة',
  discountTotal: 'الخصم',
  taxTotal: 'الضريبة',
  total: 'الإجمالي المستحق',
  amountPaid: 'المدفوع',
  amountDue: 'المتبقي',
  billTo: 'فاتورة إلى',
  from: 'من',
  date: 'التاريخ',
  dueDate: 'تاريخ الاستحقاق',
  validUntil: 'صالح حتى',
  reference: 'المرجع',
  notes: 'ملاحظات',
  terms: 'الشروط',
  taxId: 'الرقم الضريبي',
  status: 'الحالة',
  issuedBy: 'أصدرها',
  page: 'صفحة',
};

const DICTIONARIES: Record<string, Dictionary> = { en: EN, ar: AR };

export function labelsFor(locale: string): Dictionary {
  return DICTIONARIES[primaryLanguage(locale)] ?? EN;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Characters the in-process PDF writer can print; everything else becomes `?`. */
const WRITER_SAFE_PUNCTUATION = new Set([0x2014, 0x2013, 0x2018, 0x2019, 0x201c, 0x201d, 0x2026]);

export function isWriterSafeText(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code <= 126) continue;
    if (code === 0x0a || code === 0x0d || code === 0x09) continue;
    if (WRITER_SAFE_PUNCTUATION.has(code)) continue;
    return false;
  }
  return true;
}

/** True when printing this document in-process would lose text. */
export function containsUnrepresentableText(model: RevenueDocumentModel): boolean {
  const strings: (string | undefined)[] = [
    model.number,
    model.status,
    model.currency,
    model.reference,
    model.notes,
    model.terms,
    model.notice,
    model.issuedBy,
  ];
  const parties: (DocumentParty | undefined)[] = [model.seller, model.buyer];
  for (const party of parties) {
    if (!party) continue;
    strings.push(party.name, party.taxId, party.email, party.phone, ...(party.addressLines ?? []));
  }
  for (const line of model.lines) {
    strings.push(line.description, line.sku);
  }
  for (const entry of model.taxBreakdown ?? []) {
    strings.push(entry.name);
  }
  return strings.some((value) => (typeof value === 'string' ? !isWriterSafeText(value) : false));
}

function partyBlock(party: DocumentParty | undefined, title: string): string {
  if (!party) return '';
  const rows: string[] = ['<div class="party-title">' + escapeHtml(title) + '</div>'];
  rows.push('<div class="party-name">' + escapeHtml(party.name) + '</div>');
  for (const line of party.addressLines ?? []) {
    rows.push('<div class="party-line">' + escapeHtml(line) + '</div>');
  }
  if (party.taxId) rows.push('<div class="party-line">' + escapeHtml(party.taxId) + '</div>');
  if (party.email) rows.push('<div class="party-line">' + escapeHtml(party.email) + '</div>');
  if (party.phone) rows.push('<div class="party-line">' + escapeHtml(party.phone) + '</div>');
  return '<div class="party">' + rows.join('') + '</div>';
}

function metaRow(label: string, value: string | undefined): string {
  if (!value) return '';
  return (
    '<tr><th>' + escapeHtml(label) + '</th><td dir="auto">' + escapeHtml(value) + '</td></tr>'
  );
}

export interface HtmlDocumentOptions {
  locale: string;
}

export function renderRevenueDocumentHtml(
  model: RevenueDocumentModel,
  options: HtmlDocumentOptions
): string {
  const locale = options.locale;
  const direction = textDirection(locale);
  const t = labelsFor(locale);
  const money = (value: number) => formatMoney(value, { symbol: model.currency });

  const meta = [
    metaRow(t.status, model.status),
    metaRow(t.date, model.issueDate),
    metaRow(t.dueDate, model.dueDate),
    metaRow(t.validUntil, model.validUntil),
    metaRow(t.reference, model.reference),
    metaRow(t.issuedBy, model.issuedBy),
  ].join('');

  const lines = model.lines
    .map((line) => {
      const cells = [
        '<td class="desc" dir="auto">' + escapeHtml(line.description) +
          (line.sku ? '<span class="sku" dir="ltr">' + escapeHtml(line.sku) + '</span>' : '') +
          '</td>',
        '<td class="num">' + escapeHtml(String(line.quantity)) + '</td>',
        '<td class="num">' + escapeHtml(money(line.unitPrice)) + '</td>',
        '<td class="num">' + escapeHtml(line.discountPercent ? line.discountPercent + '%' : '-') + '</td>',
        '<td class="num">' + escapeHtml(line.taxPercent ? line.taxPercent + '%' : '-') + '</td>',
        '<td class="num">' + escapeHtml(money(line.total)) + '</td>',
      ];
      return '<tr>' + cells.join('') + '</tr>';
    })
    .join('');

  const taxRows = (model.taxBreakdown ?? [])
    .map(
      (entry) =>
        '<tr><th>' + escapeHtml(entry.name + ' ' + entry.rate + '%') + '</th><td class="num">' +
        escapeHtml(money(entry.amount)) + '</td></tr>'
    )
    .join('');

  const totals = [
    '<tr><th>' + escapeHtml(t.subtotal) + '</th><td class="num">' + escapeHtml(money(model.subtotal)) + '</td></tr>',
    model.discountTotal
      ? '<tr><th>' + escapeHtml(t.discountTotal) + '</th><td class="num">' + escapeHtml(money(model.discountTotal)) + '</td></tr>'
      : '',
    taxRows,
    '<tr class="grand"><th>' + escapeHtml(t.total) + '</th><td class="num">' + escapeHtml(money(model.total)) + '</td></tr>',
    model.amountPaid
      ? '<tr><th>' + escapeHtml(t.amountPaid) + '</th><td class="num">' + escapeHtml(money(model.amountPaid)) + '</td></tr>'
      : '',
    model.amountDue !== undefined
      ? '<tr class="due"><th>' + escapeHtml(t.amountDue) + '</th><td class="num">' + escapeHtml(money(model.amountDue)) + '</td></tr>'
      : '',
  ]
    .filter(Boolean)
    .join('');

  const notice = model.notice
    ? '<div class="notice" dir="auto">' + escapeHtml(model.notice) + '</div>'
    : '';
  const notes = model.notes
    ? '<section class="block"><h2>' + escapeHtml(t.notes) + '</h2><p dir="auto">' + escapeHtml(model.notes) + '</p></section>'
    : '';
  const terms = model.terms
    ? '<section class="block"><h2>' + escapeHtml(t.terms) + '</h2><p dir="auto">' + escapeHtml(model.terms) + '</p></section>'
    : '';

  return [
    '<!doctype html>',
    '<html lang="' + escapeHtml(locale) + '" dir="' + direction + '">',
    '<head><meta charset="utf-8">',
    '<style>',
    'html{-webkit-print-color-adjust:exact;print-color-adjust:exact}',
    'body{font-family:"Noto Naskh Arabic","Noto Sans Arabic",Amiri,"DejaVu Sans","FreeSans",sans-serif;',
    'font-size:10pt;color:#1f2933;margin:0}',
    '.head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #1f2933;padding-bottom:8px}',
    '.kind{font-size:18pt;font-weight:700;letter-spacing:.5px}',
    '.number{font-size:11pt;margin-top:2px}',
    '.meta{font-size:8.5pt;border-collapse:collapse}',
    '.meta th{text-align:start;font-weight:600;color:#5b6672;padding-inline-end:8px}',
    '.meta td{padding:0}',
    '.parties{display:flex;gap:24px;margin:14px 0}',
    '.party{flex:1;font-size:9pt;line-height:1.5}',
    '.party-title{font-size:7.5pt;text-transform:uppercase;letter-spacing:.6px;color:#5b6672;margin-bottom:3px}',
    '.party-name{font-weight:700;font-size:10pt}',
    'table.lines{width:100%;border-collapse:collapse;margin-top:6px}',
    'table.lines th{font-size:7.5pt;text-transform:uppercase;letter-spacing:.4px;color:#5b6672;',
    'text-align:start;border-bottom:1px solid #cbd2d9;padding:4px 6px}',
    'table.lines td{padding:5px 6px;border-bottom:1px solid #e4e7eb;vertical-align:top}',
    'table.lines td.num,table.lines th.num{text-align:end;white-space:nowrap}',
    '.sku{display:block;font-size:7.5pt;color:#7b8794}',
    '.totals{width:52%;margin-inline-start:auto;border-collapse:collapse;margin-top:10px;font-size:9.5pt}',
    '.totals th{text-align:start;font-weight:500;color:#3e4c59;padding:3px 6px}',
    '.totals td{padding:3px 6px;text-align:end;white-space:nowrap}',
    '.totals tr.grand th,.totals tr.grand td{border-top:1.5px solid #1f2933;font-weight:700;font-size:11pt}',
    '.totals tr.due th,.totals tr.due td{font-weight:700}',
    '.notice{border:1px solid #f0b429;background:#fffaf0;padding:8px 10px;margin:10px 0;font-size:9pt}',
    '.block h2{font-size:7.5pt;text-transform:uppercase;letter-spacing:.5px;color:#5b6672;margin:14px 0 3px}',
    '.block p{margin:0;font-size:9pt;line-height:1.55;white-space:pre-wrap}',
    '.foot{margin-top:18px;border-top:1px solid #e4e7eb;padding-top:6px;font-size:7.5pt;color:#7b8794}',
    '</style></head>',
    '<body>',
    '<div class="head"><div><div class="kind">' + escapeHtml(t[model.kind]) + '</div>',
    '<div class="number" dir="ltr">' + escapeHtml(model.number) + '</div></div>',
    '<table class="meta">' + meta + '</table></div>',
    '<div class="parties">' + partyBlock(model.seller, t.from) + partyBlock(model.buyer, t.billTo) + '</div>',
    notice,
    '<table class="lines"><thead><tr>',
    '<th>' + escapeHtml(t.description) + '</th>',
    '<th class="num">' + escapeHtml(t.qty) + '</th>',
    '<th class="num">' + escapeHtml(t.unitPrice) + '</th>',
    '<th class="num">' + escapeHtml(t.discount) + '</th>',
    '<th class="num">' + escapeHtml(t.tax) + '</th>',
    '<th class="num">' + escapeHtml(t.amount) + '</th>',
    '</tr></thead><tbody>' + lines + '</tbody></table>',
    '<table class="totals">' + totals + '</table>',
    notes,
    terms,
    '<div class="foot" dir="ltr">' + escapeHtml(model.number) + '</div>',
    '</body></html>',
  ].join('');
}
