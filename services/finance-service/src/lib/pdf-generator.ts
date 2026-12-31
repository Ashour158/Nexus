import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NexusError } from '@nexus/service-utils';
import { Decimal } from 'decimal.js';
import { formatMoney } from './money.js';
import puppeteer from 'puppeteer-core';

// Flags for the system Chromium the image ships (Alpine `chromium`, at
// CHROMIUM_PATH=/usr/bin/chromium-browser). The previous config used
// @sparticuz/chromium's AWS-Lambda-tuned args against that Alpine binary, which
// crashed the browser on launch (`TargetCloseError: Target closed`). These are the
// standard containerized-Chromium flags: no sandbox (we run unprivileged), and no
// reliance on /dev/shm (tiny in containers) so the tab process doesn't get killed.
const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--no-zygote',
  '--font-render-hinting=none',
];


// Reuse Chromium, never page state. Each render has a fresh isolated context.
// Bound queued work and expire requests before upstream HTTP deadlines.
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let tail = Promise.resolve();
let pending = 0;

async function startBrowser() {
  // Chromium needs writable XDG paths even for a headless, in-memory PDF.
  // The service user may have no writable home in a container.
  const profile = await mkdtemp(join(tmpdir(), 'finance-chromium-'));
  const cleanup = () => rm(profile, { recursive: true, force: true, maxRetries: 3 })
    .catch(() => console.warn('Failed to remove temporary PDF browser configuration'));
  try {
    const instance = await puppeteer.launch({
      env: { ...process.env, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile },
      args: CHROMIUM_ARGS,
      defaultViewport: null,
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium-browser',
      timeout: 5000,
      protocolTimeout: 6000,
      headless: true,
    });
    instance.once('disconnected', () => { void cleanup(); });
    return instance;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function render(html: string): Promise<Buffer> {
  clearTimeout(idle);
  if (!browser?.connected) browser = await startBrowser();
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', req => {
      void (req.url().startsWith('data:') ? req.continue() : req.abort()).catch(() => undefined);
    });
    await page.setContent(html, { waitUntil: 'load', timeout: 4000 });
    return Buffer.from(await page.pdf({
      format: 'A4', printBackground: true, timeout: 5000,
      margin: { top: '12mm', right: '12mm', bottom: '12mm', left: '12mm' },
    }));
  } finally {
    await context.close();
  }
}

function releaseBrowser() {
  const previous = browser;
  browser = undefined;
  if (!previous) return;
  const child = previous.process();
  const terminate = () => {
    if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL');
  };
  const deadline = setTimeout(terminate, 5000).unref();
  void previous.close().catch(terminate).finally(() => clearTimeout(deadline));
}

export async function generatePDF(html: string): Promise<Buffer> {
  const busy = () => new NexusError('PDF_BUSY', 'PDF preparation is busy. Please retry shortly.', 503);
  if (Buffer.byteLength(html) > 2_000_000) throw new NexusError('PDF_TOO_LARGE', 'Reduce the document or template size.', 413);
  if (pending >= 4) throw busy();
  pending++;
  const start = Date.now();
  const result = tail.then(async () => {
    if (Date.now() - start > 5000) throw busy();
    try {
      return await render(html);
    } catch (cause) {
      releaseBrowser();
      console.error('PDF renderer unavailable', cause instanceof Error ? cause.name : 'unexpected error');
      throw new NexusError('PDF_RENDER_FAILED', 'PDF preparation failed. Retry or contact your administrator.', 503);
    }
  });
  tail = result.then(() => undefined, () => undefined);
  try { return await result; }
  finally {
    if (--pending === 0) idle = setTimeout(releaseBrowser, 30_000).unref();
  }
}

export function buildInvoiceHTML(invoice: {
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  status?: string;
  creditedAmount?: number | string;
  withholdingAmount?: number | string;
  pendingChequeAmount?: number | string;
  paidAmount?: number | string;
  discountAmount?: number | string;
  vendor: { name: string; address: string; trn?: string; email?: string; phone?: string };
  buyer: { name: string; address: string; trn?: string; email?: string };
  lineItems: { description: string; qty: number | string; unitPrice: number | string; discount?: number | string; total: number | string; taxRate?: number | string; taxAmount?: number | string }[];
  subtotal: number | string;
  taxBreakdown: { taxName: string; rate: number | string; amount: number | string }[];
  totalTax: number | string;
  grandTotal: number | string;
  notes?: string;
  paymentTerms?: string;
  /** French invoice compliance — rendered when `siret` is present. */
  siret?: string;
  apeCode?: string;
  capitalSocial?: string;
  rcs?: string;
  legalForm?: string;
  vatNumber?: string;
  paymentTermsText?: string;
  latePaymentPenalty?: string;
}): string {
  const escape = (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const net = new Decimal(invoice.grandTotal).minus(invoice.withholdingAmount ?? 0).minus(invoice.creditedAmount ?? 0);
  const paid = invoice.paidAmount ?? (invoice.status === 'PAID' ? net : 0);
  const pending = invoice.pendingChequeAmount ?? 0;
  const balance = invoice.status === 'VOID' || invoice.status === 'PAID' ? 0 : Decimal.max(0, net.minus(paid).minus(pending));
  const fmt = (n: number | string | Decimal) => formatMoney(n, { currency: invoice.currency });

  const lineItemRows = invoice.lineItems
    .map(
      (item) => `
    <tr>
      <td class="desc">${escape(item.description)}</td>
      <td class="num">${escape(item.qty)}</td>
      <td class="num">${fmt(item.unitPrice)}</td>
      <td class="num">${fmt(item.discount ?? 0)}</td>
      <td class="num">${item.taxRate ? `${escape(item.taxRate)}%` : '—'}</td>
      <td class="num">${item.taxAmount ? fmt(item.taxAmount) : '—'}</td>
      <td class="num bold">${fmt(item.total)}</td>
    </tr>
  `
    )
    .join('');

  const frenchLegalHtml = invoice.siret
    ? `
  <div style="margin-top: 20px; padding-top: 12px; border-top: 1px solid #e5e7eb; font-size: 9px; color: #6b7280;">
    <p><strong>Mentions légales obligatoires :</strong></p>
    ${invoice.siret ? `<p>SIRET : ${escape(invoice.siret)}${invoice.apeCode ? ` | APE : ${escape(invoice.apeCode)}` : ''}</p>` : ''}
    ${invoice.rcs ? `<p>RCS ${escape(invoice.rcs)}${invoice.legalForm ? ` | Forme juridique : ${escape(invoice.legalForm)}` : ''}</p>` : ''}
    ${invoice.capitalSocial ? `<p>Capital social : ${escape(invoice.capitalSocial)}</p>` : ''}
    ${invoice.vatNumber ? `<p>N° TVA intracommunautaire : ${escape(invoice.vatNumber)}</p>` : ''}
    ${invoice.paymentTermsText ? `<p>${escape(invoice.paymentTermsText)}</p>` : '<p>Règlement à réception de facture</p>'}
    <p>${
      (invoice.latePaymentPenalty && escape(invoice.latePaymentPenalty)) ??
      'En cas de retard de paiement, des pénalités de retard au taux légal en vigueur seront appliquées. Indemnité forfaitaire pour frais de recouvrement : 40 €.'
    }</p>
    <p>Escompte pour paiement anticipé : néant.</p>
  </div>`
    : '';

  const taxRows = invoice.taxBreakdown
    .map(
      (t) => `
    <tr class="tax-row">
      <td colspan="4">${escape(t.taxName)} (${escape(t.rate)}%)</td>
      <td class="num">${escape(invoice.currency)} ${fmt(t.amount)}</td>
    </tr>
  `
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Segoe UI', system-ui, sans-serif; font-size: 12px; color: #1a1a2e; }
  .invoice { max-width: 800px; margin: 0 auto; padding: 32px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 32px; }
  .logo { font-size: 28px; font-weight: 800; color: #4f46e5; letter-spacing: -1px; }
  .logo span { color: #111827; }
  .invoice-meta { text-align: right; }
  .invoice-meta h1 { font-size: 22px; font-weight: 700; color: #111827; margin-bottom: 4px; }
  .invoice-meta .number { font-size: 14px; color: #6b7280; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 28px; }
  .party h3 { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #9ca3af; margin-bottom: 6px; }
  .party .name { font-size: 14px; font-weight: 600; color: #111827; margin-bottom: 2px; }
  .party .trn { font-size: 11px; color: #6b7280; margin-top: 4px; background: #f3f4f6; display: inline-block; padding: 2px 6px; border-radius: 4px; }
  .party p { color: #6b7280; line-height: 1.5; }
  .dates { display: flex; gap: 24px; padding: 12px 16px; background: #f9fafb; border-radius: 8px; margin-bottom: 24px; }
  .date-item label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; color: #9ca3af; display: block; }
  .date-item span { font-size: 13px; font-weight: 600; color: #111827; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
  thead th { background: #4f46e5; color: white; padding: 10px 12px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.3px; }
  thead th.num { text-align: right; }
  tbody td { padding: 10px 12px; border-bottom: 1px solid #f3f4f6; color: #374151; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.bold { font-weight: 600; }
  td.desc { max-width: 280px; }
  .totals { margin-left: auto; width: 280px; }
  .totals table { margin-bottom: 0; }
  .totals td { padding: 6px 12px; border-bottom: none; }
  .tax-row td { color: #6b7280; font-size: 11px; }
  .subtotal-row td { font-weight: 500; }
  .grand-total td { font-size: 15px; font-weight: 700; color: #4f46e5; border-top: 2px solid #e5e7eb; padding-top: 10px; }
  .footer { margin-top: 32px; padding-top: 20px; border-top: 1px solid #e5e7eb; display: flex; justify-content: space-between; align-items: flex-end; }
  .notes { color: #6b7280; font-size: 11px; max-width: 360px; }
  .payment-terms { text-align: right; font-size: 11px; color: #6b7280; }
</style>
</head>
<body>
<div class="invoice">
  <div class="header">
    <div class="logo">${escape(invoice.vendor.name)}</div>
    <div class="invoice-meta">
      <h1>INVOICE ${invoice.status ? escape(invoice.status) : ''}</h1>
      <div class="number">${escape(invoice.invoiceNumber)}</div>
    </div>
  </div>
  <div class="parties">
    <div class="party">
      <h3>From</h3>
      <div class="name">${escape(invoice.vendor.name)}</div>
      <p>${escape(invoice.vendor.address).replace(/\n/g, '<br>')}</p>
      ${invoice.vendor.trn ? `<div class="trn">TRN: ${escape(invoice.vendor.trn)}</div>` : ''}
      ${invoice.vendor.email ? `<p>${escape(invoice.vendor.email)}</p>` : ''}
    </div>
    <div class="party">
      <h3>Bill To</h3>
      <div class="name">${escape(invoice.buyer.name)}</div>
      <p>${escape(invoice.buyer.address).replace(/\n/g, '<br>')}</p>
      ${invoice.buyer.trn ? `<div class="trn">TRN: ${escape(invoice.buyer.trn)}</div>` : ''}
      ${invoice.buyer.email ? `<p>${escape(invoice.buyer.email)}</p>` : ''}
    </div>
  </div>
  <div class="dates">
    <div class="date-item"><label>Invoice Date</label><span>${escape(invoice.issueDate)}</span></div>
    <div class="date-item"><label>Due Date</label><span>${escape(invoice.dueDate)}</span></div>
    <div class="date-item"><label>Currency</label><span>${escape(invoice.currency)}</span></div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Description</th><th class="num">Qty</th><th class="num">List price</th><th class="num">Discount</th>
        <th class="num">Tax %</th><th class="num">Tax Amt</th><th class="num">Net</th>
      </tr>
    </thead>
    <tbody>${lineItemRows}</tbody>
  </table>
  <div class="totals">
    <table>
      <tr class="subtotal-row"><td>Gross subtotal</td><td class="num">${escape(invoice.currency)} ${fmt(invoice.subtotal)}</td></tr>
      <tr><td>Discount</td><td class="num">− ${escape(invoice.currency)} ${fmt(invoice.discountAmount ?? 0)}</td></tr>
      ${taxRows}
      <tr class="tax-row"><td>Total Tax</td><td class="num">${escape(invoice.currency)} ${fmt(invoice.totalTax)}</td></tr>
      <tr><td>Invoice total</td><td class="num">${escape(invoice.currency)} ${fmt(invoice.grandTotal)}</td></tr>
      <tr><td>Credits</td><td class="num">− ${escape(invoice.currency)} ${fmt(invoice.creditedAmount ?? 0)}</td></tr>
      <tr><td>Withholding tax</td><td class="num">− ${escape(invoice.currency)} ${fmt(invoice.withholdingAmount ?? 0)}</td></tr>
      <tr><td>Net payable</td><td class="num">${escape(invoice.currency)} ${fmt(net)}</td></tr>
      <tr><td>Deposited cheques (pending clearance)</td><td class="num">${escape(invoice.currency)} ${fmt(pending)}</td></tr>
      <tr><td>Paid</td><td class="num">${escape(invoice.currency)} ${fmt(paid)}</td></tr>
      <tr class="grand-total"><td>TOTAL DUE</td><td class="num">${escape(invoice.currency)} ${fmt(balance)}</td></tr>
    </table>
  </div>
  <div class="footer">
    ${invoice.notes ? `<div class="notes"><strong>Notes:</strong> ${escape(invoice.notes)}</div>` : '<div></div>'}
    <div class="payment-terms">${invoice.paymentTerms ? `<p>${escape(invoice.paymentTerms)}</p>` : ''}</div>
  </div>
  ${frenchLegalHtml}
</div>
</body>
</html>`;
}
