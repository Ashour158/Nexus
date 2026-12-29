import { it, expect } from 'vitest';
import { prepareProducts, productExample } from './product-import';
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
