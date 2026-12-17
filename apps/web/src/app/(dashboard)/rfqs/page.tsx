'use client';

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
  const token = useAuthStore((s) => s.accessToken);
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
  const list = useQuery({
    queryKey: ['rfqs'],
    queryFn: async () => {
      const res = await fetch('/api/finance/rfqs', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      return (json.data?.data ?? json.data ?? []) as RFQ[];
    },
  });

  const create = useMutation({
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
    <CRMModuleShell>
      <CRMPageHeader
        icon={ClipboardList}
        title="RFQs"
        actions={<ExportButton module="rfqs" />}
      />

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
                    description="Create your first Request for Quotation to start procurement"
                    action={(
                      <button
                        onClick={() => document.getElementById('rfq-title')?.focus()}
                        className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-on-primary hover:bg-primary/90"
                      >
                        + New RFQ
                      </button>
                    )}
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

