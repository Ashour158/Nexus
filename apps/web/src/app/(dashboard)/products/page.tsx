'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { useProducts, useDeleteProduct, type Product } from '@/hooks/use-products';
import { useQuery } from '@tanstack/react-query';
import { Boxes, CheckCircle2, Factory, Layers, Package, Pencil, Plus, PauseCircle } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { ProductImport } from '@/components/import/ProductImport';
import { ExportButton } from '@/components/export/ExportButton';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

import { currencyPrices } from './currency-prices';
import { currencyDigits } from '@/lib/currency';
import { Kits, useKits } from './kit-editor';
type Vendor = {
  id: string;
  name: string;
  code?: string;
  currency: string;
  isActive: boolean;
  products?: unknown[];
};

export default function ProductsPage(): JSX.Element {
  const permitted = useAuthStore(s => s.hasPermission('products:read'));
  return permitted ? <ProductCatalog /> : <section role="alert" className="p-6">
    <h1>Products</h1>
    Your role does not have catalog access. Ask your workspace administrator for access.
  </section>;
}

function ProductCatalog() {
  const router = useRouter();
  const token = useAuthStore((s) => s.accessToken);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [activity, setActivity] = useState('all');
  const [tab, setTab] = useState<'products' | 'kits' | 'vendors'>('products');

  const canCreate = hasPermission('products:create');
  const canUpdate = hasPermission('products:update');
  const canDelete = hasPermission('products:delete');

  const [deleting, setDeleting] = useState<Product | null>(null);

  const authHeaders = (): Record<string, string> =>
    token ? { Authorization: `Bearer ${token}` } : {};

  const productsQuery = useProducts({ page, search, limit: 25, isActive: activity === 'all' ? undefined : activity === 'active' });
  const kitsQuery = useKits();
  const vendorsQuery = useQuery({
    queryKey: ['vendors'],
    queryFn: async () => {
      const res = await fetch('/api/finance/vendors', { headers: authHeaders() });
      if (!res.ok) throw new Error(`Failed to load vendors (${res.status})`);
      const json = await res.json();
      return (json.data ?? []) as Vendor[];
    },
  });

  const deleteMutation = useDeleteProduct();
  const products = useMemo(() => productsQuery.data?.data ?? [], [productsQuery.data]);
  const kits = useMemo(() => kitsQuery.data ?? [], [kitsQuery.data]);
  const vendors = useMemo(() => vendorsQuery.data ?? [], [vendorsQuery.data]);
  const activeProducts = useMemo(() => products.filter((p) => p.isActive ?? true).length, [products]);


  return (
    <CRMModuleShell className="space-y-6">
      <CRMPageHeader
        eyebrow="Catalog"
        icon={Package}
        title="Catalog"
        description="Priced products, bundled kits, and supplying vendors that quotes and orders draw from."
        actions={
          <>
            {tab === 'products' && canCreate && <ProductImport />}
            {tab === 'products' ? <ExportButton module="products" visible={products} /> : null}
            {tab === 'products' && canCreate ? (
              <Button onClick={() => router.push('/products/new')}>
                <Plus className="h-4 w-4" /> New Product
              </Button>
            ) : null}
          </>
        }
        metrics={
          <CRMMetricGrid>
            <CRMMetricCard icon={Boxes} label="Products" value={productsQuery.data?.total ?? 0} note={search || activity !== 'all' ? "matching products" : "in catalog"} />
            <CRMMetricCard icon={CheckCircle2} label="Active" value={activeProducts} note="on this page" tone="emerald" />
            <CRMMetricCard icon={Layers} label="Kits" value={kits.length} note="bundled offers" tone="orange" />
            <CRMMetricCard icon={Factory} label="Vendors" value={vendors.length} note="supplying partners" tone="amber" />
          </CRMMetricGrid>
        }
      />

      <CRMToolbar>
        <CRMSegmentedControl
          value={tab}
          onChange={setTab}
          options={[
            { value: 'products', label: 'Products', icon: Boxes },
            { value: 'kits', label: 'Kits', icon: Layers },
            { value: 'vendors', label: 'Vendors', icon: Factory },
          ]}
        />
        {tab === 'products' && <>
          <select aria-label="Catalog status" className="rounded-md border border-outline-variant bg-surface p-2 text-sm"
            value={activity} onChange={event => { setActivity(event.target.value); setPage(1); }}>
            <option value="all">All products</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
          <input type="search" aria-label="Search products" placeholder="Search by name or SKU" value={search}
            onChange={e => { setSearch(e.target.value); setPage(1); }}
            className="rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm" />
        </>}
      </CRMToolbar>

      {tab === 'products' ? (
        <CRMTableShell>
          {productsQuery.isLoading ? (
            <div className="space-y-2 p-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-9 animate-pulse rounded bg-surface-container-high" />
              ))}
            </div>
          ) : productsQuery.isError ? (
            <div className="p-5">
              <CRMErrorState
                title="Unable to load products"
                description="The catalog service did not respond."
                action={
                  <Button variant="secondary" onClick={() => void productsQuery.refetch()}>
                    Retry
                  </Button>
                }
              />
            </div>
          ) : (
            <table className="min-w-full text-sm">
              <thead className="bg-surface-container-low text-start text-xs uppercase tracking-wide text-on-surface-variant">
                <tr>
                  <th className="px-3 py-2 text-start">Name</th>
                  <th className="px-3 py-2 text-start">SKU</th>
                  <th className="px-3 py-2 text-start">Price</th>
                  <th className="px-3 py-2 text-start">Status</th>
                  {canUpdate || canDelete ? <th className="px-3 py-2 text-end">Actions</th> : null}
                </tr>
              </thead>
              <tbody>
                {products.map((p) => (
                  <tr key={p.id} className="border-t border-outline-variant">
                    <td className="px-3 py-2">
                      <div>
                        <Link className="font-medium text-primary hover:underline" href={'/products/' + p.id}>{p.name}</Link>
                        <p className="text-xs text-on-surface-variant">
                          {p.type} · {p.taxable ? 'Taxable' + (p.taxCode ? ' · ' + p.taxCode : '') : 'Non-taxable'}
                        </p>
                        {p.nameAr ? (
                          <span className="mt-0.5 block text-xs text-on-surface-variant" dir="rtl" lang="ar">
                            {p.nameAr}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-3 py-2">{p.sku}</td>
                    <td className="px-3 py-2">
                      {p.currency} {Number(p.listPrice ?? 0).toLocaleString(undefined, {minimumFractionDigits: currencyDigits(p.currency), maximumFractionDigits: 3})}
                      {currencyPrices(p).map(price => <span key={price.currency} className="block text-xs text-on-surface-variant">
                        {price.currency} {price.listPrice.toLocaleString(undefined,{maximumFractionDigits:3})}
                        {price.salesStart && ' · from ' + price.salesStart}{price.salesEnd && ' · through ' + price.salesEnd}
                      </span>)}
                    </td>
                    <td className="px-3 py-2">
                      <CRMStatusBadge tone={(p.isActive ?? true) ? 'emerald' : 'slate'}>
                        {(p.isActive ?? true) ? 'Active' : 'Inactive'}
                      </CRMStatusBadge>
                      {typeof p.customFields?.salesStart === 'string' && p.customFields.salesStart && <p className="text-xs">From {p.customFields.salesStart}</p>}
                      {typeof p.customFields?.salesEnd === 'string' && p.customFields.salesEnd && <p className="text-xs">Through {p.customFields.salesEnd}</p>}
                    </td>
                    {canUpdate || canDelete ? (
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          {canUpdate ? (
                            <button
                              onClick={() => router.push('/products/' + p.id)}
                              aria-label={`Edit ${p.name}`}
                              className="rounded p-1.5 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                            >
                              <Pencil className="h-4 w-4" />
                            </button>
                          ) : null}
                          {canDelete && p.isActive !== false ? (
                            <button
                              onClick={() => setDeleting(p)}
                              aria-label={`Deactivate ${p.name}`}
                              className="rounded p-1.5 text-error hover:bg-error-container hover:text-error"
                            >
                              <PauseCircle className="h-4 w-4" />
                            </button>
                          ) : null}
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
                {products.length === 0 ? (
                  <tr>
                    <td colSpan={5}>
                      <CRMEmptyState
                        icon={Package}
                        title={search || activity !== 'all' ? "No matching products" : "No products yet"}
                        description="Build your catalog so quotes and orders can reference priced items."
                        action={
                          canCreate ? (
                            <Button onClick={() => router.push('/products/new')}>
                              <Plus className="h-4 w-4" /> Add your first product
                            </Button>
                          ) : undefined
                        }
                      />
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          )}
        </CRMTableShell>
      ) : null}

      {tab === 'products' && (page > 1 || productsQuery.data?.hasNextPage) && (
        <div className="flex items-center justify-end gap-3 text-sm">
          <Button variant="secondary" disabled={page === 1 || productsQuery.isFetching} onClick={() => setPage(page - 1)}>Previous</Button>
          Page {page} of {productsQuery.data?.totalPages}
          <Button variant="secondary" disabled={!productsQuery.data?.hasNextPage || productsQuery.isFetching} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}

      {tab === 'kits' ? (
        <CRMCard title="Product kits" description="Group compatible components for faster quoting.">
          <Kits query={kitsQuery}/>
        </CRMCard>
      ) : null}

      {tab === 'vendors' ? (
        <CRMTableShell>
          <table className="min-w-full text-sm">
            <thead className="bg-surface-container-low text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-3 py-2 text-start">Vendor</th>
                <th className="px-3 py-2 text-start">Code</th>
                <th className="px-3 py-2 text-start">Currency</th>
                <th className="px-3 py-2 text-start">Products</th>
                <th className="px-3 py-2 text-start">Status</th>
              </tr>
            </thead>
            <tbody>
              {vendors.map((vendor) => (
                <tr key={vendor.id} className="border-t border-outline-variant">
                  <td className="px-3 py-2 font-medium text-on-surface">{vendor.name}</td>
                  <td className="px-3 py-2">{vendor.code ?? '-'}</td>
                  <td className="px-3 py-2">{vendor.currency}</td>
                  <td className="px-3 py-2">{vendor.products?.length ?? 0}</td>
                  <td className="px-3 py-2">
                    <CRMStatusBadge tone={vendor.isActive ? 'emerald' : 'slate'}>
                      {vendor.isActive ? 'Active' : 'Inactive'}
                    </CRMStatusBadge>
                  </td>
                </tr>
              ))}
              {vendors.length === 0 ? (
                <tr>
                  <td colSpan={5}>
                    <CRMEmptyState
                      icon={Factory}
                      title="No vendors found"
                      description="Vendors supply the products you resell through quotes and orders."
                    />
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </CRMTableShell>
      ) : null}

      <Modal
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Deactivate product"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-sm text-on-surface-variant">
            Deactivate <span className="font-medium text-on-surface">{deleting?.name}</span> for new quotes?
            Existing quotes keep their prices. A catalog editor can reactivate this item.
          </p>
          {deleteMutation.isError ? (
            <p className="rounded-lg bg-error-container px-3 py-2 text-sm text-error">
              Could not deactivate this product.
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              isLoading={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id, { onSuccess: () => { setDeleting(null); if (activity === 'active' && products.length === 1 && page > 1) setPage(page - 1); } })}
            >
              Deactivate
            </Button>
          </div>
        </div>
      </Modal>
    </CRMModuleShell>
  );
}
