import { CreateProductSchema, readImportCsv, type CreateProductInput } from '@nexus/validation';

export const productFields = ['sku','name','type','currency','listPrice','taxable','taxCode','category','description','cost','billingType','billingPeriod','nameAr','descriptionAr','unitAr'];
export const productExample = [productFields,
  ['P-101','Pump','PHYSICAL','EGP','1200','yes','VAT','Equipment','Floor pump','800','ONE_TIME','','','',''],
  ['S-101','Inspection','SERVICE','EGP','250','no','','Service','Annual inspection','','RECURRING','YEARLY','','','']];
export type ImportRow = {row:number; sku:string; name:string; product?:CreateProductInput; issue?:string; saved?:boolean};

export function prepareProducts(csv:string):ImportRow[] {
  const {headers,rows} = readImportCsv(csv);
  if(rows.length>200) throw new Error('Split the catalog into files with at most 200 products.');
  const columns=headers.map(h=>productFields.find(f=>f.toLowerCase()===h.replace(/[ _-]/g,'').toLowerCase()));
  if(columns.includes(undefined) || new Set(columns).size!==columns.length) throw new Error('Use unique template column names. Remove unrecognized columns before importing.');
  for(const key of productFields.slice(0,6)) if(!columns.includes(key)) throw new Error('Missing required column '+key);
  const skus=rows.map(row=>row[columns.indexOf('sku')]?.trim().toUpperCase() ?? '');
  return rows.map((row,i)=>{
    const input:Record<string,string>=Object.fromEntries(columns.map((field,j)=>[field,row[j]?.trim() ?? '']));
    const ref={row:i+2, sku:input.sku ?? '',name:input.name ?? ''};
    if(row.length!==headers.length) return {...ref,issue:'Wrong number of cells'};
    if(!ref.sku || !ref.name) return {...ref,issue:'Name and SKU are required'};
    if(skus.indexOf(skus[i]!)!==skus.lastIndexOf(skus[i]!)) return {...ref,issue:'Duplicate SKU in this file'};
    if(!/^(yes|no|true|false)$/i.test(input.taxable!)) return {...ref,issue:'Use yes or no for taxable'};
    if(!/^[a-z]{3}$/i.test(input.currency!)) return {...ref,issue:'Enter a three-letter currency'};
    const currency=input.currency!.toUpperCase();
    const monetary=/^(?:0|[1-9]\d{0,10})(?:\.\d{1,3})?$/;
    if(!monetary.test(input.listPrice!) || (input.cost && !monetary.test(input.cost))) return {...ref,issue:'Use a positive price or zero and up to three decimal places'};
    if(input.billingType?.toUpperCase()==='RECURRING' && !input.billingPeriod) return {...ref,issue:'Recurring items need a billing period'};
    const parsed=CreateProductSchema.safeParse({
      ...Object.fromEntries(Object.entries(input).filter(([,value])=>value)), currency,
      type:input.type!.toUpperCase(), taxable:/^(yes|true)$/i.test(input.taxable!),
      billingType: input.billingType?.toUpperCase() || 'ONE_TIME',
      listPrice:Number(input.listPrice),cost:input.cost ? Number(input.cost) : undefined,
    });
    return parsed.success ? {...ref,product:parsed.data} : {...ref,issue:'Check '+parsed.error.issues.map(issue=>issue.path.join('.')).join(', ')};
  });
}
