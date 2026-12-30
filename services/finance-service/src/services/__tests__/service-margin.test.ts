import { expect, it } from 'vitest';
import { Money } from '../../lib/settlement-engine.js';
import { summarizeInvoices } from '../invoices.service.js';
import { snapshotServiceCosts, serviceMargin } from '../service-margin.js';

it('uses currency scale on settled balances and decimal-free invoices', () => {
  const balance = (currency: string) => summarizeInvoices([{ status: 'PAID', currency,
    _sum: { total: new Money(0), paidAmount: null, pendingChequeAmount: null, withholdingAmount: null } }])[0];
  expect(balance('KWD')).toMatchObject({ collected: '0.000', outstanding: '0.000' });
  expect(balance('USD')).toMatchObject({ collected: '0.00', outstanding: '0.00' });
  expect(balance('JPY')).toMatchObject({ collected: '0', outstanding: '0' });
});

it('retains verified costs through partial credit and reversal, excluding tax', async () => {
  const products = [{ id: 'a', cost: new Money('4.12'), currency: 'KWD' }, { id: 'b', cost: new Money('1.234'), currency: 'KWD' }];
  const db = { product: { findMany: async () => products }, vendorProduct: { findMany: async () => [] } } as never;
  const items = [{ productId: 'a', quantity: 1, unitPrice: 12.345, listPrice: 12.345, total: 12.345, taxAmount: 0 },
    { productId: 'b', quantity: 1, unitPrice: 4.321, listPrice: 4.321, total: 4.321, taxAmount: 0.123 }];
  const pricing = { items, lineMargins: [{ productId: 'a', cost: 4.12 }, { productId: 'b', cost: 1.234 }] };
  const snap = await snapshotServiceCosts(db, 't', 'KWD', pricing as never);
  const invoice = { total: new Money('16.789'), taxAmount: new Money('0.123'), currency: 'KWD',
    creditedAmount: new Money('4.444'), lineItems: items } as never;
  const credit = { netAmount: '4.321', taxAmount: '0.123' };
  expect(serviceMargin(invoice, snap, [credit])).toEqual({ contribution: '6.991', quotedCost: '5.354', netRevenue: '12.345', currency: 'KWD' });
  expect(serviceMargin(invoice, snap, [])).toBeNull();
  expect(serviceMargin(invoice, null, [credit])).toBeNull();
  Object.assign(invoice, { creditedAmount: new Money(0) });
  expect(serviceMargin(invoice, snap, [credit, { taxAmount: '-0.123', netAmount: '-4.321' }])).toMatchObject({ contribution: '11.312' });
  items[0]!.quantity = 2;
  expect(serviceMargin(invoice, snap, [])).toBeNull();
  items[0]!.quantity = 1;
  products[1]!.currency = 'USD';
  await expect(snapshotServiceCosts(db, 't', 'KWD', pricing as never)).resolves.toBeUndefined();
  products[1]!.currency = 'KWD';
  pricing.lineMargins.pop();
  await expect(snapshotServiceCosts(db, 't', 'KWD', pricing as never)).resolves.toBeUndefined();
});

it('snapshots the quote-currency offer and never relabels primary costs', async () => {
  const offer = {currency:'KWD',listPrice:40,floor:35,cost:20.125};
  const db = {
    product:{findMany: async () => [{id:'sku',currency:'USD',cost:71,customFields:{currencyPrices:[offer]}}]},
    vendorProduct:{findMany: async () => [{productId:'sku',currency:'USD',costPrice:50,isPreferred:true}]},
  } as never;
  const pricing = {items:[{productId:'sku',quantity:2}],lineMargins:[{productId:'sku',cost:40.25}]};
  expect(await snapshotServiceCosts(db,'tenant','KWD',pricing as never)).toEqual({
    currency:'KWD',lines:[{productId:'sku',quantity:2,cost:'40.250'}],
  });
  offer.cost = 25;
  expect(await snapshotServiceCosts(db,'tenant','KWD',pricing as never)).toBeUndefined();
});
