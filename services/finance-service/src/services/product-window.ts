import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { checkDocumentCurrency, precision } from '../lib/settlement-engine.js';
import { ValidationError } from '@nexus/service-utils';

function fieldsOf(value: unknown) {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function productAvailability(fields: unknown, today=new Date().toISOString().slice(0,10)) {
  const {salesStart,salesEnd}=fieldsOf(fields);
  function day(input:unknown) {
    if (input==null || input==='') return '';
    if (typeof input==='string' && /^\d{4}-\d{2}-\d{2}$/.test(input)
      && Number.isFinite(Date.parse(input)) && new Date(input).toISOString().slice(0,10)===input) return input;
    throw new ValidationError('Use valid catalog dates in YYYY-MM-DD format.');
  }
  const from=day(salesStart), to=day(salesEnd);
  if (from && to && from>to) throw new ValidationError('Sales must end on or after their start date.');
  if (from && today<from) return 'Sales begin '+from;
  if (to && today>to) return 'Sales ended '+to;
  return null;
}

// Each alternative is a separate commercial offer for the same SKU, never
// an exchange-rate conversion. Monetary rules in the primary currency do
// not carry across. Dates include both endpoints and use the catalog clock.
const amount = z.number().finite().nonnegative().max(999_999_999_999);
const alternatives = z.array(z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  listPrice: amount.positive(),
  cost: amount,
  floor: amount,
  salesStart: z.string().optional(),
  salesEnd: z.string().optional(),
}).strict()).max(32);

export function catalogPrices(fields: unknown, primary: string) {
  const value = fieldsOf(fields).currencyPrices;
  if (value === undefined) return [];
  const parsed = alternatives.safeParse(value);
  if (!parsed.success) throw new ValidationError('Provide a selling price, cost and floor for each additional currency.');
  const seen = new Set([primary]);
  for (const price of parsed.data) {
    const code = price.currency;
    checkDocumentCurrency(code);
    if (seen.has(code)) throw new ValidationError('Use a different currency for each price.');
    seen.add(code);
    if ([price.listPrice, price.cost, price.floor].some(n => new Decimal(n).dp() > precision(code))) {
      throw new ValidationError('Check the decimal places for ' + code + '.');
    }
    if (price.floor > price.listPrice) throw new ValidationError('The minimum price cannot exceed list price.');
    productAvailability(price);
  }
  return parsed.data;
}
