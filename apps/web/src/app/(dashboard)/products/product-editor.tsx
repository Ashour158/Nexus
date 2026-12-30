'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { CreateProductInput } from '@nexus/validation';
import { useAuthStore } from '@/stores/auth.store';
import { useCreateProduct, useUpdateProduct, type Product } from '@/hooks/use-products';
import { RecordTab } from '@/components/layout/record-tabs';
import { Button } from '@/components/ui/button';
import { currencyPrices, documentCurrencies } from './currency-prices';
import { currencyDigits, SUPPORTED_CURRENCIES } from '@/lib/currency';

const field = 'mt-1 block w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm font-normal text-on-surface focus:border-primary disabled:bg-surface-container-low';
const section = 'grid gap-4 rounded-xl border border-outline-variant bg-surface p-5 text-sm font-medium md:grid-cols-2';
const currencies = [...SUPPORTED_CURRENCIES.map(c => c.code), 'QAR', 'KWD', 'BHD', 'OMR'];

function floorValues(rule?: Record<string, unknown>): Record<string, unknown> {
  const floors = rule?.floors;
  return floors && typeof floors === 'object' && !Array.isArray(floors) ? floors as Record<string, unknown> : {};
}

function withMinimum(rules: CreateProductInput['pricingRules'], value: string) {
  const floor = rules.find(rule => rule.type === 'FLOOR');
  const floors = { ...floorValues(floor) };
  if (value) floors.DEFAULT = Number(value);
  else delete floors.DEFAULT;
  const others = rules.filter(rule => rule.type !== 'FLOOR');
  return Object.keys(floors).length ? [...others, { ...floor, type: 'FLOOR', floors }] : others;
}

export function ProductEditor({ product }: { product?: Product }) {
  const router = useRouter();
  const create = useCreateProduct();
  const update = useUpdateProduct();
  const canSave = useAuthStore(s => s.hasPermission(product ? 'products:update' : 'products:create'));
  const [error, setError] = useState('');
  const salesStart=String(product?.customFields?.salesStart??'');
  const salesEnd=String(product?.customFields?.salesEnd??'');
  const rules = Array.isArray(product?.pricingRules) ? product.pricingRules : [];
  const minimum = String(floorValues(rules.find(rule => rule.type === 'FLOOR')).DEFAULT ?? '');
  const [base, setBase] = useState(product?.currency ?? 'USD');
  const [offers, setOffers] = useState(() => currencyPrices(product).map(price => ({
    currency: price.currency, listPrice: String(price.listPrice), cost: String(price.cost ?? ''), floor: String(price.floor ?? ''),
    salesStart: price.salesStart ?? '', salesEnd: price.salesEnd ?? '',
  })));
  const [pricesChanged, setPricesChanged] = useState(false);
  const next = documentCurrencies.find(code => code !== base && !offers.some(offer => offer.currency === code));
  function edit(prices: typeof offers) { setOffers(prices); setPricesChanged(true); }
  const pending = create.isPending || update.isPending;
  if (!product && !canSave) return <p role="alert">You do not have permission to create products.</p>;

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || pending) return;
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? '').trim();
    if (!text('name') || !text('sku')) return setError('Enter a product name and SKU.');
    if (Number(text('minimum')) > Number(text('listPrice'))) return setError('Minimum price cannot exceed list price.');
    const pricingRules = withMinimum(rules, text('minimum'));
    if (product?.cost != null && !text('cost')) return setError('Enter a cost or keep the previous amount.');
    if (text('salesEnd') && text('salesStart')>text('salesEnd')) return setError('Sales must end on or after their start date.');
    if (offers.some(row => row.currency === base)) return setError('Remove the additional price in the main currency first.');
    for (const row of offers) {
      if (!(Number(row.listPrice) > 0) || !row.floor || !row.cost || Number(row.floor) > Number(row.listPrice)) {
        return setError('Enter a positive price, cost and minimum for ' + row.currency + '. The minimum cannot exceed the price.');
      }
      if (row.salesEnd && row.salesStart > row.salesEnd) return setError('Check the sales dates for ' + row.currency + '.');
    }
    const changed=pricesChanged || text('salesStart')!==salesStart || text('salesEnd')!==salesEnd;
    const customFields={...product?.customFields,salesStart:text('salesStart'),salesEnd:text('salesEnd'),
      ...(pricesChanged && { currencyPrices: offers.map(price => ({...price, listPrice: Number(price.listPrice),
        cost: Number(price.cost), floor: Number(price.floor)})) })};
    setError('');
    const fields = {
      name: text('name'), sku: text('sku'), category: text('category'),
      nameAr: text('nameAr'), unitAr: text('unitAr'), description: text('description'),
      descriptionAr: text('descriptionAr'), type: text('type') as CreateProductInput['type'],
      currency: text('currency'), listPrice: Number(text('listPrice')),
      cost: text('cost') ? Number(text('cost')) : undefined,
      billingType: text('billingType') as CreateProductInput['billingType'],
      billingPeriod: text('billingPeriod') || (text('billingType') === 'RECURRING' ? 'MONTHLY' : ''),
      taxable: form.has('taxable'), taxCode: text('taxCode'),
      isActive: form.has('isActive'),
      ...(changed ? {customFields} : {}),
    };
    if (product) {
      // Never replace tiers, rules or custom fields with creation defaults on edit.
      update.mutate({ id: product.id, data: { ...fields, ...(text('minimum') !== minimum && { pricingRules }) } },
        { onSuccess: () => router.push('/products') });
    } else {
      create.mutate({ ...fields, pricingRules, customFields, priceTiers: [] },
        { onSuccess: () => router.push('/products') });
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-5">
      <RecordTab title={product?.name ?? 'New product'} />
      <Link className="text-sm text-primary underline" href="/products">Back to catalog</Link>
      <h1 className="text-2xl font-semibold">{product?.name ?? 'New product'}</h1>
      <form onSubmit={save} className="space-y-4">
        <fieldset disabled={!canSave || pending} className="space-y-4">
          <section className={section}>
            <h2 className="text-base font-semibold md:col-span-2">Product details</h2>
            <label>Name (EN)<input className={field} name="name" required maxLength={200} defaultValue={product?.name} /></label>
            <label>SKU<input className={field} name="sku" required maxLength={100} defaultValue={product?.sku} /></label>
            <label>Product type<select className={field} name="type" defaultValue={product?.type ?? 'SERVICE'}>
              {['PHYSICAL','SERVICE','DIGITAL','BUNDLE','SUBSCRIPTION'].map(type => <option key={type} value={type}>{type.toLowerCase()}</option>)}
            </select></label>
            <label>Category<input className={field} name="category" maxLength={100} defaultValue={product?.category ?? ''} /></label>
            <label>Description (EN)<textarea className={field} name="description" maxLength={2000} defaultValue={product?.description ?? ''} /></label>
            <label>Description (AR)<textarea className={field} dir="rtl" name="descriptionAr" maxLength={2000} defaultValue={product?.descriptionAr ?? ''} /></label>
            <label>Name (AR)<input className={field} dir="rtl" name="nameAr" maxLength={200} defaultValue={product?.nameAr ?? ''} /></label>
            <label>Unit (AR)<input className={field} dir="rtl" name="unitAr" maxLength={50} defaultValue={product?.unitAr ?? ''} /></label>
            <label>Sales start<input className={field} type="date" name="salesStart" defaultValue={salesStart} /></label>
            <label>Sales end<input className={field} type="date" name="salesEnd" defaultValue={salesEnd} /></label>
            <p className="text-xs text-on-surface-variant md:col-span-2">Dates include the full UTC day. Leave either boundary blank for no limit. Existing quotes retain their agreed prices.</p>
            <label><input type="checkbox" name="isActive"  defaultChecked={product?.isActive ?? true} /> Active in catalog</label>
          </section>
          <section className={section}>
            <h2 className="text-base font-semibold md:col-span-2">Pricing and billing</h2>
            <label>Currency<select className={field} name="currency" value={base} onChange={event => setBase(event.target.value)}>
              {Array.from(new Set([...currencies, product?.currency ?? 'USD'])).map(code => <option key={code}>{code}</option>)}
            </select></label>
            <label>Billing type<select className={field} name="billingType" defaultValue={product?.billingType ?? 'ONE_TIME'}>
              {['ONE_TIME','RECURRING','USAGE','MILESTONE'].map(type => <option key={type} value={type}>{type.toLowerCase().replace('_',' ')}</option>)}
            </select></label>
            <label>List price<input className={field} required name="listPrice" type="number" min="0" step={10 ** -currencyDigits(base)} defaultValue={product?.listPrice} /></label>
            {canSave && <label>Default minimum price<input className={field} name="minimum" type="number" min="0"
              step={10 ** -currencyDigits(base)} defaultValue={minimum}/></label>}
            <label>Unit cost<input className={field} name="cost" type="number" min="0" step="0.001" defaultValue={product?.cost ?? ''} /></label>
            <label>Billing period<select className={field} name="billingPeriod" defaultValue={product?.billingPeriod ?? ''}>
              <option value="">Default (monthly if recurring)</option>
              {Array.from(new Set(['WEEKLY','MONTHLY','QUARTERLY','ANNUAL',...(product?.billingPeriod?[product.billingPeriod]:[])])).map(period=><option key={period} value={period}>{period.toLowerCase()}</option>)}
            </select></label>
            <label>Tax code<input className={field} name="taxCode" maxLength={50} defaultValue={product?.taxCode ?? ''} /></label>
            <label><input type="checkbox" name="taxable" defaultChecked={product?.taxable ?? true} /> Taxable</label>
            {canSave && <p className="text-xs font-normal text-on-surface-variant md:col-span-2">
              The default minimum applies in {base}. Tier-specific limits take precedence. A lower manual offer requires approval.
              {!documentCurrencies.includes(base) && ' This catalog currency is unavailable for commercial documents. Add a supported currency price to quote this product.'}
            </p>}
          </section>
          <section className={section}>
            <h2 className="text-base font-semibold">Additional currency prices</h2>
            {canSave && next && <button type="button" className="justify-self-start text-primary underline md:justify-self-end"
              onClick={() => edit([...offers, {currency: next, listPrice:'',cost:'',floor:'',salesStart:'',salesEnd:''}])}>
              Add currency price
            </button>}
            <p className="text-xs font-normal text-on-surface-variant md:col-span-2">
              Each price is fixed in its own currency. Quotes use it during the selected UTC dates and the product sales window.
              Quantity tiers in {base} apply only to {base} quotes.
            </p>
            {offers.map((row, i) => {
              const set = (key: keyof typeof row, value: string) => edit(offers.map((old, index) =>
                i === index ? {...old, [key]: value} : old));
              const step = 10 ** -currencyDigits(row.currency);
              return <fieldset key={i} className="grid gap-3 border-t border-outline-variant pt-3 sm:grid-cols-2 md:col-span-2 md:grid-cols-4">
                <legend className="sr-only">Additional price {i+1}</legend>
                <label>Price currency<select className={field} value={row.currency} onChange={e=>set('currency',e.target.value)}>
                  {[...new Set([row.currency, ...documentCurrencies])].map(code => <option key={code}
                    disabled={code === base || offers.some((p,j) => j !== i && p.currency === code)}>{code}</option>)}
                </select></label>
                <label>Selling price<input className={field} type="number" step={step} min={step} required
                  value={row.listPrice} onChange={e=>set('listPrice',e.target.value)} /></label>
                {canSave && <>
                  <label>Minimum price<input className={field} type="number" step={step} min={0} required
                    value={row.floor} onChange={e=>set('floor',e.target.value)} /></label>
                  <label>Local unit cost<input className={field} type="number" step={step} min={0} required
                    value={row.cost} onChange={e=>set('cost',e.target.value)} /></label>
                </>}
                <label>Effective from<input className={field} type="date" value={row.salesStart} onChange={e=>set('salesStart',e.target.value)} /></label>
                <label>Effective through<input className={field} type="date" value={row.salesEnd} onChange={e=>set('salesEnd',e.target.value)} /></label>
                {canSave && <button type="button" className="self-end justify-self-start pb-2 text-error underline"
                  onClick={()=>edit(offers.filter((_, index)=>i!==index))}>Remove {row.currency} price</button>}
              </fieldset>;
            })}
          </section>
        </fieldset>
        {(error || create.error || update.error) && <p role="alert" className="text-error">{error || create.error?.message || update.error?.message}</p>}
        {canSave && <Button type="submit" isLoading={pending}>{product ? 'Save changes' : 'Create product'}</Button>}
      </form>
    </div>
  );
}
