import { CreateProductSchema, readImportCsv, type CreateProductInput } from '@nexus/validation';
import { currencyDigits } from '@/lib/currency';

export const productFields = ['sku','name','type','currency','listPrice','taxable','taxCode','category','description','cost','billingType','billingPeriod','nameAr','descriptionAr','unitAr','minimumPrice','salesStart','salesEnd','isActive'];
export const productExample = [productFields,
  ['P-101','Pump','PHYSICAL','EGP','1200','yes','VAT','Equipment','Floor pump','800','ONE_TIME','','','','','950','','','yes'],
  ['S-101','Inspection','SERVICE','EGP','250','no','','Service','Annual inspection','','RECURRING','YEARLY','','','','','','','yes']];
export type ImportRow = {
  row:number; sku:string; name:string; product?:CreateProductInput; issue?:string; saved?:boolean;
  cells?: Record<string, string>;
};

export function prepareProducts(csv:string):ImportRow[] {
  const {headers,rows} = readImportCsv(csv);
  if(rows.length>200) throw new Error('Split the catalog into files with at most 200 products.');
  const columns=headers.map(h=>productFields.find(f=>f.toLowerCase()===h.replace(/[ _-]/g,'').toLowerCase()));
  if(columns.includes(undefined) || new Set(columns).size!==columns.length) throw new Error('Use unique template column names. Remove unrecognized columns before importing.');
  for(const key of productFields.slice(0,6)) if(!columns.includes(key)) throw new Error('Missing required column '+key);
  return validateRows(rows.map((row,i)=>{
    const input:Record<string,string>=Object.fromEntries(columns.map((field,j)=>[field,row[j]?.trim() ?? '']));
    const ref={row:i+2, sku:input.sku ?? '',name:input.name ?? ''};
    if(row.length!==headers.length) return {...ref,issue:'Wrong number of cells. Fix the column count in the source file.'};
    return {...ref,cells:input};
  }));
}

export function repairProduct(rows: ImportRow[], row: number, cells: Record<string, string>) {
  return validateRows(rows.map(entry => entry.row !== row || entry.saved || !entry.cells ? entry : {
    row, sku: cells.sku ?? '', name: cells.name ?? '', cells,
  }));
}

function validateRows(rows: ImportRow[]): ImportRow[] {
  const skus = rows.map(row => row.sku.trim().toUpperCase());
  return rows.map((entry, i) => {
    // Keep completed writes and server rejections intact while repairing other rows.
    if (!entry.cells || entry.saved || (entry.issue && entry.product)) return entry;
    const input = entry.cells;
    const ref = { row: entry.row, sku: entry.sku, name: entry.name, cells: input };
    if(!ref.sku || !ref.name) return {...ref,issue:'Name and SKU are required'};
    if(skus.indexOf(skus[i]!)!==skus.lastIndexOf(skus[i]!)) return {...ref,issue:'Duplicate SKU in this file'};
    if(!/^(yes|no|true|false)$/i.test(input.taxable ?? '')) return {...ref,issue:'Use yes or no for taxable'};
    if(input.isActive && !/^(yes|no|true|false)$/i.test(input.isActive)) return {...ref,issue:'Use yes or no for isActive'};
    if(!/^[a-z]{3}$/i.test(input.currency ?? '')) return {...ref,issue:'Enter a three-letter currency'};
    const currency=input.currency!.toUpperCase();
    const monetary=/^(?:0|[1-9]\d{0,10})(?:\.\d{1,3})?$/;
    for(const key of ['listPrice','cost','minimumPrice']) {
      const value = input[key];
      if (key !== 'listPrice' && !value) continue;
      const digits = key === 'cost' ? 3 : currencyDigits(currency);
      if (!monetary.test(value ?? '') || (value?.split('.')[1]?.replace(/0+$/, '').length ?? 0) > digits) {
        return {...ref,issue:'Enter a nonnegative '+key+' with up to '+digits+' decimal places for '+currency+'.'};
      }
    }
    if (Number(input.minimumPrice) > Number(input.listPrice)) return {...ref,issue:'Minimum price cannot exceed list price.'};
    const { salesStart = '', salesEnd = '' } = input;
    for (const date of [salesStart, salesEnd]) {
      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0,10) !== date)) return {...ref, issue:'Use valid sales dates in YYYY-MM-DD format.'};
    }
    if (salesEnd && salesStart > salesEnd) return {...ref,issue:'Sales must end on or after their start date.'};
    if(input.billingType?.toUpperCase()==='RECURRING' && !input.billingPeriod) return {...ref,issue:'Recurring items need a billing period'};
    const parsed=CreateProductSchema.safeParse({
      ...Object.fromEntries(Object.entries(input).filter(([,value])=>value)), currency,
      type:(input.type ?? '').toUpperCase(), taxable:/^(yes|true)$/i.test(input.taxable!),
      isActive: !input.isActive || /^(yes|true)$/i.test(input.isActive),
      pricingRules: input.minimumPrice ? [{type:'FLOOR', floors:{DEFAULT:Number(input.minimumPrice)}}] : [],
      customFields: { ...(salesStart && {salesStart}), ...(salesEnd && {salesEnd}) },
      billingType: input.billingType?.toUpperCase() || 'ONE_TIME',
      listPrice:Number(input.listPrice),cost:input.cost ? Number(input.cost) : undefined,
    });
    return parsed.success ? {...ref,product:parsed.data} : {...ref,issue:'Check '+parsed.error.issues.map(issue=>issue.path.join('.')).join(', ')};
  });
}
