import { z } from 'zod';
import { discountPercent, assertMapping, MappingError, request, taxes, type Destination, type ErpAdapter, type Invoice, type Receipt } from './contracts.js';

const row = z.object({ id: z.number().int().positive() }).catchall(z.unknown());
const relation = z.tuple([z.number(), z.string()]);
const id = z.number().int().positive();
const widget = z.object({ content: z.array(z.object({
  partial_id: id, account_payment_id: z.union([id, z.literal(false)]).nullish(),
  amount: z.union([z.string(), z.number()]), date: z.string().date(), is_exchange: z.boolean().optional(),
})) });

/** Odoo JSON-RPC, with the technical user and company pinned per connection. */
export function odoo(config: Destination, fetcher: typeof fetch): ErpAdapter {
  assertMapping(config.uid && config.database && config.companyId && config.currencyId, 'Missing Odoo database, uid, companyId or currencyId');
  async function execute(model: string, method: string, args: unknown[], options = {}): Promise<unknown> {
    const response = z.object({ result: z.unknown().optional(), error: z.unknown().optional() }).parse(await request(fetcher, config.origin + '/jsonrpc', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'call', params: {
        service: 'object', method: 'execute_kw',
        args: [config.database, config.uid, config.apiKey, model, method, args, {
          context: { allowed_company_ids: [config.companyId] }, ...options,
        }],
      } }),
    }));
    if (response.error) throw new Error('Odoo RPC rejected');
    return response.result;
  }
  const find = async (model: string, domain: unknown[], fields: string[]) =>
    z.array(row).parse(await execute(model, 'search_read', [domain], { fields }));
  async function ensure(model: string, domain: unknown[], data: unknown) {
    const rows = await find(model, domain, ['id']);
    assertMapping(rows.length <= 1, 'Ambiguous Odoo reference');
    return rows[0]?.id ?? id.parse(await execute(model, 'create', [data]));
  }
  const company = ['company_id', '=', config.companyId];
  async function send(invoice: Invoice, customerId: string, key: string, sourceId?: string) {
    const type = sourceId ? 'out_refund' : 'out_invoice';
    const mapped = taxes(config, invoice);
    const ref = invoice.invoiceNumber + ' / ' + key;
    const move = await ensure('account.move', [company, ['ref', '=', ref], ['move_type', '=', type], ['partner_id', '=', Number(customerId)]], {
      company_id: config.companyId, partner_id: Number(customerId), currency_id: config.currencyId, move_type: type, ref,
      invoice_date: invoice.issuedAt.slice(0,10), invoice_date_due: invoice.dueAt?.slice(0,10),
      reversed_entry_id: sourceId ? Number(sourceId) : undefined,
      narration: 'Nexus ' + invoice.clearanceUuid + ' WHT ' + invoice.withholdingTaxAmount,
      invoice_line_ids: invoice.lines.map((line, i) => [0, 0, {
        name: line.description, discount: discountPercent(line), price_unit: line.unitPrice, quantity: line.quantity,
        tax_ids: [[6, 0, mapped[i].filter(Boolean)]],
      }]),
    });
    if (invoice.pdfBase64) {
      const name = invoice.invoiceNumber + '.pdf';
      await ensure('ir.attachment', [['res_model', '=', 'account.move'], ['res_id', '=', move], ['name', '=', name]],
        { res_model: 'account.move', res_id: move, name, datas: invoice.pdfBase64, mimetype: 'application/pdf' });
    }
    return String(move);
  }
  return {
    async pushCustomer(person, key) {
      const term = person.creditDays === undefined ? undefined : config.paymentTermIds[String(person.creditDays)];
      assertMapping(person.creditDays === undefined || term, 'Map credit terms first');
      return String(await ensure('res.partner', [company, ['ref', '=', key]], {
        company_id: config.companyId, ref: key, name: person.name, vat: person.taxId ?? undefined,
        email: person.email ?? undefined, street: person.address ?? undefined, is_company: true,
        property_payment_term_id: term,
      }));
    },
    pushInvoice: send,
    pushCreditNote: send,
    async pullPayments(invoice, externalId) {
      const [move] = await find('account.move', [company, ['id', '=', Number(externalId)], ['move_type', '=', 'out_invoice']],
        ['state', 'invoice_payments_widget', 'currency_id']);
      assertMapping(move && relation.parse(move.currency_id)[1] === invoice.currency, 'Invoice missing or currency changed');
      if (move.state !== 'posted' || !move.invoice_payments_widget) return [];
      const details = move.invoice_payments_widget;
      const parts = widget.parse(typeof details === 'string' ? JSON.parse(details) : details).content.filter(p => p.account_payment_id && !p.is_exchange);
      if (!parts.length) return [];
      const payments = await find('account.payment', [company, ['id', 'in', parts.map(p => p.account_payment_id)],
        ['payment_type', '=', 'inbound']], ['state', 'is_matched', 'payment_method_line_id']);
      const receipts: Receipt[] = [];
      for (const part of parts) {
        const payment = payments.find(p => p.id === part.account_payment_id);
        if (!payment || !(payment.state === 'paid' || (payment.state === 'posted' && payment.is_matched === true))) continue;
        receipts.push({ externalId: String(part.partial_id), invoiceId: invoice.invoiceId, amount: String(part.amount),
          currency: invoice.currency, paidAt: part.date + 'T00:00:00Z',
          method: /cheque|check/i.test(relation.parse(payment.payment_method_line_id)[1]) ? 'CHEQUE' : 'BANK_TRANSFER' });
      }
      return receipts;
    },
    async pullAging(customerId) {
      const moves = await find('account.move', [company, ['partner_id', '=', Number(customerId)], ['move_type', '=', 'out_invoice'],
        ['state', '=', 'posted'], ['amount_residual', '>', 0]], ['currency_id', 'invoice_date', 'invoice_date_due', 'amount_residual']);
      return moves.map(m => {
        if (!m.invoice_date_due) throw new MappingError('Missing Odoo invoice due date');
        return { amount: String(m.amount_residual), currency: relation.parse(m.currency_id)[1],
          issued: String(m.invoice_date), due: String(m.invoice_date_due) };
      });
    },
  };
}
