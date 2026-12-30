import { it, expect } from 'vitest';
import { prepareProducts, productExample, repairProduct } from './product-import';
const template=productExample.map(row=>row.join(',')).join('\n');

it('parses both catalog examples and preserves units, tax and billing',()=>{
 const rows=prepareProducts(template);
 expect(rows[0]?.product).toMatchObject({sku:'P-101',type:'PHYSICAL',taxable:true,listPrice:1200});
 expect(rows[1]?.product).toMatchObject({sku:'S-101',taxable:false,billingType:'RECURRING',billingPeriod:'YEARLY'});
});
it('rejects duplicate SKUs, bad costs, missing prices and unrecognized columns before submission',()=>{
 expect(prepareProducts(template.replace('S-101','p-101')).every(row=>row.issue)).toBe(true);
 for(const value of ['', '-99','1e4','9.9999']) expect(prepareProducts(template.replace('1200',value))[0]?.issue).toBeTruthy();
 expect(()=>prepareProducts(template.replace('listPrice','badPrice'))).toThrow();
});

it('repairs duplicates across the file and preserves already imported and unconfirmed rows', () => {
  const source = 'name,sku,currency,type,listPrice,taxable,minimumPrice,isActive,salesStart,salesEnd\n' +
    'Pump,S1,EGP,PHYSICAL,10,yes,9,yes,,\n' +
    'Visit,S1,KWD,SERVICE,12.345,no,10.125,no,2030-01-01,2030-02-01\n' +
    'Meter,S3,USD,PHYSICAL,13.125,no,5,yes,,';
  const rows = prepareProducts(source);
  expect(rows[0]?.issue).toContain('Duplicate');
  expect(rows[2]?.issue).toContain('listPrice');
  const repaired = repairProduct(rows, 3, { ...rows[1]!.cells, sku: 'S2' });
  expect(repaired[0]?.product?.sku).toBe('S1');
  expect(repaired[1]?.product).toMatchObject({ sku: 'S2', listPrice: 12.345, taxable: false, isActive: false,
    pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: 10.125 } }], customFields: { salesStart: '2030-01-01', salesEnd: '2030-02-01' } });
  repaired[0]!.saved = true;
  repaired[1]!.issue = 'SKU already in use';
  const final = repairProduct(repaired, 4, { ...rows[2]!.cells, listPrice: '13.12' });
  expect(final[0]).toBe(repaired[0]);
  expect(final[1]).toBe(repaired[1]);
  expect(final[2]?.product?.listPrice).toBe(13.12);
  expect(repairProduct(final, 4, { ...final[2]!.cells, salesStart: '2026-02-30' })[2]?.issue).toMatch(/valid sales dates/);
  expect(repairProduct(final, 4, { ...final[2]!.cells, minimumPrice: '29' })[2]?.issue).toMatch(/cannot exceed/);
});
