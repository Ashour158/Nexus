'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { CreateProductInput } from '@nexus/validation';
import { useAuthStore } from '@/stores/auth.store';
import { useCreateProduct, useUpdateProduct, type Product } from '@/hooks/use-products';
import { RecordTab } from '@/components/layout/record-tabs';
import { Button } from '@/components/ui/button';
import { SUPPORTED_CURRENCIES } from '@/lib/currency';

const field = 'mt-1 block w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm font-normal text-on-surface focus:border-primary disabled:bg-surface-container-low';
const section = 'grid gap-4 rounded-xl border border-outline-variant bg-surface p-5 text-sm font-medium md:grid-cols-2';
const currencies = [...SUPPORTED_CURRENCIES.map(c => c.code), 'QAR', 'KWD', 'BHD', 'OMR'];

export function ProductEditor({ product }: { product?: Product }) {
  const router = useRouter();
  const create = useCreateProduct();
  const update = useUpdateProduct();
  const canSave = useAuthStore(s => s.hasPermission(product ? 'products:update' : 'products:create'));
  const [error, setError] = useState('');
  const salesStart=String(product?.customFields?.salesStart??'');
  const salesEnd=String(product?.customFields?.salesEnd??'');
  const pending = create.isPending || update.isPending;
  if (!product && !canSave) return <p role="alert">You do not have permission to create products.</p>;

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || pending) return;
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? '').trim();
    if (!text('name') || !text('sku')) return setError('Enter a product name and SKU.');
    if (product?.cost != null && !text('cost')) return setError('Enter a cost or keep the previous amount.');
    if (text('salesEnd') && text('salesStart')>text('salesEnd')) return setError('Sales must end on or after their start date.');
    const changed=text('salesStart')!==salesStart || text('salesEnd')!==salesEnd;
    const customFields={...product?.customFields,salesStart:text('salesStart'),salesEnd:text('salesEnd')};
    setError('');
    const fields = {
      name: text('name'), sku: text('sku'), category: text('category'),
      nameAr: text('nameAr'), unitAr: text('unitAr'), description: text('description'),
      descriptionAr: text('descriptionAr'), type: text('type') as CreateProductInput['type'],
      currency: text('currency'), listPrice: Number(text('listPrice')),
      cost: text('cost') ? Number(text('cost')) : undefined,
      billingType: text('billingType') as CreateProductInput['billingType'],
      billingPeriod: text('billingPeriod'), taxable: form.has('taxable'), taxCode: text('taxCode'),
      isActive: form.has('isActive'),
      ...(changed ? {customFields} : {}),
    };
    if (product) {
      // Never replace tiers, rules or custom fields with creation defaults on edit.
      update.mutate({ id: product.id, data: fields }, { onSuccess: () => router.push('/products') });
    } else {
      create.mutate({ ...fields, pricingRules: [], customFields, priceTiers: [] },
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
            <label>Currency<select className={field} name="currency" defaultValue={product?.currency ?? 'USD'}>
              {Array.from(new Set([...currencies, product?.currency ?? 'USD'])).map(code => <option key={code}>{code}</option>)}
            </select></label>
            <label>Billing type<select className={field} name="billingType" defaultValue={product?.billingType ?? 'ONE_TIME'}>
              {['ONE_TIME','RECURRING','USAGE','MILESTONE'].map(type => <option key={type} value={type}>{type.toLowerCase().replace('_',' ')}</option>)}
            </select></label>
            <label>List price<input className={field} required name="listPrice" type="number" min="0" step="0.001" defaultValue={product?.listPrice} /></label>
            <label>Unit cost<input className={field} name="cost" type="number" min="0" step="0.001" defaultValue={product?.cost ?? ''} /></label>
            <label>Billing period<select className={field} name="billingPeriod" defaultValue={product?.billingPeriod ?? ''}>
              <option value="">Default (monthly if recurring)</option>
              {Array.from(new Set(['WEEKLY','MONTHLY','QUARTERLY','ANNUAL',...(product?.billingPeriod?[product.billingPeriod]:[])])).map(period=><option key={period} value={period}>{period.toLowerCase()}</option>)}
            </select></label>
            <label>Tax code<input className={field} name="taxCode" maxLength={50} defaultValue={product?.taxCode ?? ''} /></label>
            <label><input type="checkbox" name="taxable" defaultChecked={product?.taxable ?? true} /> Taxable</label>
          </section>
        </fieldset>
        {(error || create.error || update.error) && <p role="alert" className="text-error">{error || create.error?.message || update.error?.message}</p>}
        {canSave && <Button type="submit" isLoading={pending}>{product ? 'Save changes' : 'Create product'}</Button>}
      </form>
    </div>
  );
}
