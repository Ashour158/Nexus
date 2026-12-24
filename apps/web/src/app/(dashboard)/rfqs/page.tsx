'use client';

import { FinanceAccess, FinanceDenied } from '@/components/finance/finance-access';
import { useContacts } from '@/hooks/use-contacts';
import { useProducts } from '@/hooks/use-products';
import { useDeals } from '@/hooks/use-deals';
import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import { ExportButton } from '@/components/export/ExportButton';
import { ClipboardList } from 'lucide-react';
import {
  CRMCard,
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
} from '@/components/ui/crm';

type RFQ = {
  id: string;
  rfqNumber: string;
  title: string;
  name?: string;
  status: string;
  currency: string;
  createdAt: string;
};

export default function RFQsPage(): JSX.Element {
  return <FinanceAccess permission="quotes:read" action="view RFQs"><RfqList /></FinanceAccess>;
}

function RfqList() {
  const canCreate = useAuthStore(s => ['quotes:create','deals:read','products:read','contacts:read']
    .every(permission => s.hasPermission(permission)));
  const token = useAuthStore((s) => s.accessToken);
  const list = useQuery({
    queryKey: ['rfqs', 'register'],
    retry: false,
    queryFn: async () => {
      const res = await fetch('/api/finance/rfqs', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(String(res.status));
      const json = await res.json();
      const rows = json.data?.data ?? json.data?.items ?? json.data;
      if (!Array.isArray(rows)) throw new Error('Invalid RFQ list');
      return rows as RFQ[];
    },
  });

  if (list.isLoading) return <p role="status">Loading RFQs…</p>;
  if (list.isError) {
    if (list.error.message === '403') return <FinanceDenied action="view RFQs" />;
    return <div role="alert">Could not load RFQs. <button onClick={() => void list.refetch()}>Retry</button></div>;
  }

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={ClipboardList}
        title="RFQs"
        actions={<ExportButton module="rfqs" />}
      />

      {canCreate && <RfqForm />}

      <CRMTableShell>
        <table className="w-full text-sm">
          <thead className="text-start text-xs uppercase text-on-surface-variant">
            <tr>
              <th className="px-3 py-2">RFQ #</th>
              <th className="px-3 py-2">Title</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Currency</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {(list.data ?? []).map((row) => (
              <tr key={row.id} className="border-t border-outline-variant">
                <td className="px-3 py-2">{row.rfqNumber}</td>
                <td className="px-3 py-2">{row.title ?? row.name ?? 'Untitled RFQ'}</td>
                <td className="px-3 py-2"><CRMStatusBadge>{row.status}</CRMStatusBadge></td>
                <td className="px-3 py-2">{row.currency}</td>
                <td className="px-3 py-2 text-end">
                  <Link href={`/rfqs/${row.id}`} className="rounded border border-outline-variant px-2 py-1 text-xs">
                    Open
                  </Link>
                </td>
              </tr>
            ))}
            {(list.data ?? []).length === 0 ? (
              <tr>
                <td colSpan={5} className="py-8">
                  <CRMEmptyState
                    icon={ClipboardList}
                    title="No RFQs yet"
                    description={canCreate ? 'Create your first request for quotation to start procurement.' : 'No requests for quotation are available to you.'}
                    action={canCreate ? (
                      <button
                        onClick={() => document.getElementById('rfq-title')?.focus()}
                        className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-on-primary hover:bg-primary/90"
                      >
                        + New RFQ
                      </button>
                    ) : undefined}
                  />
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </CRMTableShell>
    </CRMModuleShell>
  );
}


function RfqForm() {
  const token = useAuthStore(s => s.accessToken);
  const qc = useQueryClient();
  const [title, setTitle] = useState('');

  const [dealId, setDeal] = useState('');
  const [productId, setProduct] = useState('');
  const [contactId, setContact] = useState('');
  const [quantity, setQuantity] = useState(1);
  const deals = useDeals({ status: 'OPEN', limit: 100 });
  const products = useProducts({ isActive: true, limit: 100 });
  const deal = deals.data?.data.find(row => row.id === dealId);
  const product = products.data?.data.find(row => row.id === productId);
  const buyers = useContacts({ accountId: deal?.accountId, limit: 100 });
  const valid = Boolean(title.trim() && deal?.accountId && product && product.currency === deal.currency && quantity > 0 && contactId);
  const create = useMutation({
    onError: () => notify.error('Could not create RFQ. Check your connection and try again.'),
    mutationFn: async () => {
      if (!deal?.accountId || !product || !valid) throw new Error('Select a deal and product first.');
      const res = await fetch('/api/finance/rfqs', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), dealId, accountId: deal.accountId, contactId, currency: product.currency,
          lineItems: [{ productId, description: product.name, quantity, unitPrice: Number(product.listPrice) }] }),
      });
      return res.json();
    },
    onSuccess: (json) => {
      if (json.success) {
        notify.success('RFQ created');
        setTitle('');
        qc.invalidateQueries({ queryKey: ['rfqs'] });
      } else notify.error('Create failed', json.error?.message ?? 'Check the request details.');
    },
  });

  return (
      <CRMCard>
        <div className="flex flex-wrap gap-2">
          <input
            id="rfq-title" value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="flex-1 rounded border border-outline-variant px-3 py-2 text-sm"
            placeholder="RFQ title"
          />
          <select aria-label="Linked deal" className="rounded border p-2" value={dealId} onChange={e => { setDeal(e.target.value); setProduct(''); setContact(''); }}>
            <option value="">Choose a deal</option>
            {deals.data?.data.filter(d => d.accountId).map(d => <option key={d.id} value={d.id}>{d.name} · {d.currency}</option>)}
          </select>
          <select aria-label="Quote buyer" disabled={!deal || buyers.isPlaceholderData} className="rounded border p-2" value={contactId} onChange={e => setContact(e.target.value)}>
            <option value="">Select buyer</option>
            {deal && buyers.data?.data.filter(c => c.accountId === deal.accountId).map(c => <option key={c.id} value={c.id}>{c.firstName} {c.lastName} · {c.email}</option>)}
          </select>
          <select aria-label="Product" className="rounded border p-2" value={productId} onChange={e => setProduct(e.target.value)}>
            <option value="">Choose a product</option>
            {products.data?.data.filter(p => p.currency === deal?.currency).map(p => <option key={p.id} value={p.id}>{p.name} · {p.listPrice}</option>)}
          </select>
          <input aria-label="Quantity" className="w-24 rounded border p-2" value={quantity} type="number" min="1" onChange={e => setQuantity(Number(e.target.value))} />
          <button disabled={!valid || create.isPending} onClick={() => create.mutate()} className="rounded bg-primary px-3 py-2 text-sm text-on-primary">
            Create RFQ
          </button>
        </div>
      </CRMCard>
  );
}
