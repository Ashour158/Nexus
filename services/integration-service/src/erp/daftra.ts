import { z } from 'zod';
import { discountPercent, assertMapping, request, taxes, type Destination, type ErpAdapter, type Invoice, type Receipt } from './contracts.js';

const remoteId = z.union([z.string().regex(/^\d+$/), z.number().positive().int()]).transform(String);
const item = z.object({ id: remoteId }).catchall(z.unknown());
const page = z.object({
  data: z.array(z.record(z.string(), z.unknown())),
  pagination: z.object({ page_count: z.coerce.number().int().nonnegative() }),
});

/** api2 lists wrap each row under its entity name. Never follow returned URLs. */
export function daftra(config: Destination, fetcher: typeof fetch): ErpAdapter {
  assertMapping(config.settledStatus !== undefined && Object.keys(config.methods).length, 'Map settled status and payment methods');
  const base = config.origin + '/api2/';
  const headers = { 'content-type': 'application/json', apikey: config.apiKey,
    ...(config.bearerToken ? { authorization: 'Bearer ' + config.bearerToken } : {}) };
  async function list(resource: string, name: string, filters: Record<string, string>) {
    const rows: z.infer<typeof item>[] = [];
    for (let i = 1; ; i++) {
      const params = new URLSearchParams({ ...filters, page: String(i), limit: '100' });
      const response = page.parse(await request(fetcher, base + resource + '.json?' + params, { headers }));
      for (const result of response.data) rows.push(item.parse(result[name]));
      if (i >= response.pagination.page_count) return rows;
    }
  }
  async function add(resource: string, key: string, data: unknown) {
    const result = await request(fetcher, base + resource + '.json', {
      method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify(data),
    });
    return z.object({ id: remoteId }).parse(result).id;
  }
  async function send(invoice: Invoice, customerId: string, key: string, sourceId?: string) {
    const endpoint = sourceId ? 'credit_notes' : 'invoices';
    const matches = (await list(endpoint, sourceId ? 'CreditNote' : 'Invoice', { no: invoice.invoiceNumber }))
      .filter(row => row.no === invoice.invoiceNumber);
    if (matches.length) {
      const [row] = matches;
      assertMapping(matches.length === 1 && String(row.client_id) === customerId && String(row.notes).includes(key), 'Daftra invoice number collision');
      return row.id;
    }
    const mapped = taxes(config, invoice);
    return add(endpoint, key, {
      Invoice: {
        no: invoice.invoiceNumber, client_id: customerId, subscription_id: sourceId, currency_code: invoice.currency,
        date: invoice.issuedAt.slice(0,10), due_date: invoice.dueAt?.slice(0,10),
        notes: [key, invoice.clearanceUuid, 'WHT ' + invoice.withholdingTaxAmount].join(' / '),
      },
      InvoiceItem: invoice.lines.map((line, index) => ({
        item: line.description, discount: discountPercent(line), quantity: line.quantity, unit_price: line.unitPrice,
        tax1: mapped[index][0], tax2: mapped[index][1],
      })),
      ...(invoice.pdfBase64 && { Document: [{ name: invoice.invoiceNumber + '.pdf', file: invoice.pdfBase64 }] }),
    });
  }
  return {
    async pushCustomer(person, key) {
      const matches = (await list('clients', 'Client', {})).filter(row => row.notes === key);
      assertMapping(matches.length <= 1, 'Duplicate Daftra client references');
      return matches[0]?.id ?? add('clients', key, {
        Client: { business_name: person.name, type: 3, notes: key, address1: person.address, email: person.email,
          default_currency_code: config.currency, tax_number: person.taxId, payment_terms: person.creditDays },
      });
    },
    pushInvoice: send,
    pushCreditNote: send,
    async pullPayments(invoice, externalId) {
      const payments = await list('invoice_payments', 'InvoicePayment', { no: invoice.invoiceNumber, status: String(config.settledStatus) });
      const receipts: Receipt[] = [];
      for (const row of payments) {
        const method = config.methods[String(row.payment_method)];
        if (!method || String(row.invoice_id) !== externalId || String(row.status) !== String(config.settledStatus) || ![true, 1, '1'].includes(row.processed as boolean | number | string)) continue;
        assertMapping(row.currency_code === invoice.currency, 'Settlement currency mismatch');
        receipts.push({ externalId: row.id, invoiceId: invoice.invoiceId, amount: String(row.amount), currency: invoice.currency,
          paidAt: z.string().date().parse(String(row.date).slice(0,10)) + 'T00:00:00Z', method });
      }
      return receipts;
    },
    async pullAging(customerId) {
      const filter = { client_id: customerId, draft: '0' };
      const rows = await list('invoices', 'Invoice', filter);
      // Some api2 installs expose a due-date filter but omit due_date in list rows.
      const cutoff = new Date(Date.now() - 86400000).toISOString().slice(0,10);
      const overdue = new Set(rows.some(r => !r.due_date) ?
        (await list('invoices', 'Invoice', { ...filter, due_date_to: cutoff })).map(r => r.id) : []);
      return rows.map(r => {
        assertMapping(String(r.client_id) === customerId, 'Daftra client mismatch');
        return { amount: String(r.summary_unpaid), currency: String(r.currency_code), issued: String(r.date),
          due: r.due_date ? String(r.due_date) : overdue.has(r.id) ? cutoff : new Date().toISOString().slice(0,10) };
      });
    },
  };
}
