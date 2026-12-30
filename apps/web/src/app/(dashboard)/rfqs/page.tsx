'use client';

import { FinanceAccess, FinanceDenied } from '@/components/finance/finance-access';
import { useContact } from '@/hooks/use-contacts';
import { priceIn } from '../products/currency-prices';
import { useProduct } from '@/hooks/use-products';
import { useDeal } from '@/hooks/use-deals';
import { RecordPicker } from '@/components/crm/record-picker';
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
  const tenantId = useAuthStore(s => s.tenantId);
  const userId = useAuthStore(s => s.userId);
  const list = useQuery({
    queryKey: ['rfqs', 'register', tenantId, userId],
    retry: false,
    queryFn: async () => {
      const res = await fetch('/api/finance/rfqs', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(String(res.status));
      const json = await res.json();
      const rows = json.data?.data ?? json.data?.items ?? json.data;
      if (!Array.isArray(rows)) throw new Error('Invalid RFQ list');
      return { rows: rows as RFQ[], team: json.team };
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

      {list.data?.team === 'unavailable' && (
        <div role="alert">Your requests are available. Team membership could not be verified.{' '}
          <button type="button" className="underline" onClick={() => void list.refetch()}>Retry</button>
        </div>
      )}
      {list.data?.team === 'empty' && (
        <p role="status">Only your requests are shown. Ask an administrator to check the reporting hierarchy if you manage a sales team.</p>
      )}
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
            {(list.data?.rows ?? []).map((row) => (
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
            {(list.data?.rows ?? []).length === 0 ? (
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
  const [requiredByDate, setDate] = useState('');
  const [internalNotes, setNotes] = useState('');
  const [lines, setLines] = useState<Array<{ productId: string; quantity: number; description: string; unitPrice: number }>>([]);
  const dealQuery = useDeal(dealId);
  const buyer = useContact(contactId);
  const item = useProduct(productId);
  const deal = dealQuery.data;
  const product = item.data;
  const ready = deal?.accountId && deal.status === 'OPEN';
  const duplicate = lines.some(line => line.productId === productId);
  const localPrice = product && deal?.currency ? priceIn(product, deal.currency) : undefined;
  const candidate = product && localPrice !== undefined && !duplicate
    && Number.isFinite(quantity) && quantity > 0 && Number(localPrice) >= 0
    ? { productId, quantity, description: product.name, unitPrice: Number(localPrice) } : undefined;
  const lineItems = candidate ? [...lines, candidate] : lines;
  const valid = Boolean(title.trim() && ready && contactId && buyer.data?.accountId === deal?.accountId
    && (!productId || candidate) && lineItems.length);
  const clearProduct = () => { setQuantity(1); setProduct(''); };
  const create = useMutation({
    onError: () => notify.error('Could not create RFQ. Check your connection and try again.'),
    mutationFn: async () => {
      if (!deal?.accountId || !valid) throw new Error('Select a deal and product first.');
      const res = await fetch('/api/finance/rfqs', {
        method: 'POST',
        headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), dealId, accountId: deal.accountId, contactId, currency: deal.currency,
          lineItems, internalNotes: internalNotes.trim() || undefined, requiredByDate: requiredByDate || undefined }),
      });
      return res.json();
    },
    onSuccess: (json) => {
      if (json.success) {
        notify.success('RFQ created');
        setTitle(''); setDate(''); setNotes(''); setLines([]); clearProduct(); setDeal(''); setContact('');
        qc.invalidateQueries({ queryKey: ['rfqs'] });
      } else notify.error('Create failed', json.error?.message ?? 'Check the request details.');
    },
  });

  return (
      <CRMCard>
        <fieldset disabled={create.isPending} className="space-y-4 text-sm">
          <legend className="pb-3 text-base font-semibold">New request for quotation</legend>
          <div className="grid gap-4 md:grid-cols-2">
            <label>RFQ title<input id="rfq-title" className="block w-full rounded border p-2" value={title} onChange={e => setTitle(e.target.value)} /></label>
            <label>Required by<input className="block w-full rounded border p-2" type="date" value={requiredByDate} onChange={e => setDate(e.target.value)} /></label>
            <RecordPicker field="dealId" label="Linked deal" value={dealId} onChange={id => {
              if (id !== dealId) { setDeal(id); setContact(''); clearProduct(); setLines([]); }
            }} />
            {ready && <RecordPicker field="contactId" key={dealId} label="Quote buyer" accountId={deal?.accountId ?? undefined} value={contactId} onChange={setContact} />}
          </div>
          {deal && !ready && <p role="alert">Choose an open deal linked to an account.</p>}
          {(dealQuery.isError || item.isError || buyer.isError) && <p role="alert">A selected record could not be loaded. Check access or choose another record.</p>}
          {ready && <>
            {buyer.data && buyer.data.accountId !== deal?.accountId && <p role="alert">Select a buyer at the linked account.</p>}
            {lines.map(line => <div key={line.productId} className="flex justify-between border-b py-2">
              <span>{line.description} · {line.quantity} × {line.unitPrice.toLocaleString()} {deal?.currency}</span>
              <button onClick={() => setLines(lines.filter(row => row !== line))}>Remove</button>
            </div>)}
            <div className="grid items-end gap-3 md:grid-cols-[1fr_8rem_auto]">
              <RecordPicker field="productId" label="Product" value={productId} onChange={setProduct} />
              <label>Quantity<input className="block w-full rounded border p-2" type="number" min="1" value={quantity} onChange={e => setQuantity(Number(e.target.value))} /></label>
              <button className="rounded border p-2" disabled={!candidate} onClick={() => { if (candidate) { setLines(lineItems); clearProduct(); } }}>Add another product</button>
            </div>
            {duplicate && <p role="alert">Product already added. Remove the existing line before changing quantity.</p>}
            {product && !candidate && !duplicate && <p role="alert">Choose an active product in {deal?.currency} and enter a positive quantity.</p>}
            <p>Requested value before tax · {lineItems.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0).toLocaleString()} {deal?.currency}</p>
            <label className="block">Internal notes<textarea className="block w-full rounded border p-2" value={internalNotes} onChange={e => setNotes(e.target.value)} /></label>
          </>}
          <button disabled={!valid || create.isPending} onClick={() => create.mutate()} className="rounded bg-primary px-3 py-2 text-sm text-on-primary disabled:opacity-50">
            {create.isPending ? 'Creating…' : 'Create RFQ'}
          </button>
        </fieldset>
      </CRMCard>
  );
}
