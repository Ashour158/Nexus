import { it,expect } from 'vitest';
import { productAvailability } from './product-window.js';
import { repriceDiscount } from './quote-pricing.js';

it('includes both UTC boundaries and rejects impossible or reversed dates',()=>{
  const fields={salesStart:'2028-02-29',salesEnd:'2028-03-01'};
  expect(productAvailability(fields,'2028-02-28')).toContain('begin');
  expect(productAvailability(fields,'2028-02-29')).toBeNull();
  expect(productAvailability(fields,'2028-03-01')).toBeNull();
  expect(productAvailability(fields,'2028-03-02')).toContain('ended');
  expect(()=>productAvailability({salesStart:'2027-02-29'})).toThrow();
  expect(()=>productAvailability({...fields,salesEnd:'2027-01-01'})).toThrow();
  expect(productAvailability({})).toBeNull();
});

it.each(['USD', 'KWD'])('requires approval when a small discount takes a %s offer under its actual minimum', async currency => {
  const db = {
    product: { findMany: async () => [{ id: 'p', currency: 'USD', pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: 80, SMB: 99 } }],
      customFields: { currencyPrices: [{ currency: 'KWD', listPrice: 100, cost: 20, floor: 99 }] } }] },
    account: { findFirst: async () => ({ tier: 'SMB' }) },
    vendorProduct: { findMany: async () => [] },
    quoteApprovalTier: { findMany: async () => [] }, approvalMatrixRule: { findMany: async () => [] },
  };
  const quote = { accountId: 'a', subtotal: 100, currency, approvalRequired: false,
    lineItems: [{ productId: 'p', productName: 'Pump', listPrice: 100, quantity: 1, taxPercent: 5 }] };
  const revise = (amount: string) => repriceDiscount(db as never, 't', quote as never, amount);
  expect(await revise('1')).toMatchObject({ approvalRequired: false });
  expect(await revise('1.01')).toMatchObject({ approvalRequired: true, requiredApprovalLevel: 1,
    pricingBreakdown: { approvalReasons: ['Below minimum price for Pump'] } });
});
