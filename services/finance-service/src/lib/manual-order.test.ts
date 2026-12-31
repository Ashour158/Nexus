import { expect, it } from 'vitest';
import { reconcileManualOrder } from './manual-order.js';

const order = { currency:'USD', subtotal:20, discountAmount:0, taxAmount:0, total:20 };
it.each([
  [], [{quantity:-1,unitPrice:20}], [{quantity:2,unitPrice:12}], [{quantity:1,unitPrice:20.001}],
  [{quantity:1,unitPrice:20,total:19}], [{quantity:1,unitPrice:20,taxAmount:1}],
  [{quantity:1,unitPrice:20,currency:'EUR'}], [{quantity:1,qty:2,unitPrice:20}],
  [{quantity:1,unitPrice:20,discountPercent:101}], [{quantity:1,unitPrice:'0x14'}],
].map(lineItems=>({ lineItems })))('rejects independent headers and invalid lines $lineItems', ({lineItems})=>{
  expect(()=>reconcileManualOrder({...order,lineItems})).toThrow();
});

it('accepts only the exact extended discount and rounded tax in ledger precision', ()=>{
  const doc={currency:'KWD',subtotal:'2.010',discountAmount:'0.201',taxAmount:'0.090',total:'1.899',
    lineItems:[{unitPrice:'1.005',quantity:2,discountPercent:10,taxPercent:5,lineTotal:'1.809'}]};
  expect(()=>reconcileManualOrder(doc)).not.toThrow();
  expect(()=>reconcileManualOrder({...doc,taxAmount:0.091,total:1.9})).toThrow(/reconcile/);
});
it('does not discount a net unit price twice', ()=>{
  expect(()=>reconcileManualOrder({...order,discountAmount:2,total:18,
    lineItems:[{listPrice:10,quantity:2,unitPrice:9,discountAmount:1,discountPercent:10,total:18}]})).not.toThrow();
});
