'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CRMSidePanel } from '@/components/ui/crm';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { collectPages } from '@/lib/collect-pages';
import { currencyDigits } from '@/lib/currency';
import { previewQuoteDiscount } from '@/lib/quote-discount';
import type { PaginatedResult } from '@nexus/shared-types';
import { useQuoteRevisions } from '@/hooks/use-quotes';

type DiscountReason = { code: string; label: string };
type QuoteOption = { id: string; dealId?: string; subtotal?: string; discountAmount?: string; discountTotal?: string; quoteNumber?: string; name: string; total?: string; currency?: string };

const blankRequest = {
  quoteId: '', requestedDiscountPercent: '', reasonCode: '',
  winningProbabilityIfApproved: '', reasonNotes: '', businessImpact: '',
};

export function DiscountRequestCard({ onCreated, dealId, initialQuoteId }: {
  onCreated: () => void; dealId?: string; initialQuoteId?: string;
}) {
  const [form, setForm] = useState({ ...blankRequest, quoteId: initialQuoteId ?? '' });
  const [search, setSearch] = useState('');
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const drafts = useQuery({
    queryKey: ['quotes', 'approval-drafts', tenant, user],
    queryFn: ({signal}) => collectPages(page =>
      apiClients.quotes.get<PaginatedResult<QuoteOption>>('/quotes', {
        params: { page, limit: 100, status: 'DRAFT' }, signal,
      }), signal),
  });
  const reasonQuery = useQuery({
    queryKey: ['discount-reasons', tenant, user],
    queryFn: ({signal}) => apiClients.finance.get<DiscountReason[]>('/discount-requests/reasons', {signal}),
  });
  const reasons = reasonQuery.isError ? [] : reasonQuery.data ?? [];

  const needle = search.toLowerCase().trim();
  const quoteOptions = drafts.isError ? [] : (drafts.data?.data ?? []).filter(q =>
    (!dealId || q.dealId === dealId) && (!needle || [q.quoteNumber, q.name].some(label => label?.toLowerCase().includes(needle))));
  const selected = quoteOptions.find(q => q.id === form.quoteId);
  const revisionQuery = useQuoteRevisions(selected?.id ?? '');
  const revision = revisionQuery.data?.[0];
  const subtotal = Number(selected?.subtotal);
  const current = Number(selected?.discountAmount ?? selected?.discountTotal ?? 0);
  const prior = subtotal > 0 ? current / subtotal * 100 : 0;
  const quoteMessage = drafts.isError ? 'Quotes unavailable' : drafts.isLoading ? 'Loading draft quotes…'
    : needle ? 'No matching drafts' : 'No draft quotes available';
  const pct = Number(form.requestedDiscountPercent);
  const estimate = selected && previewQuoteDiscount(selected, pct);
  const digits = currencyDigits(selected?.currency);
  const probability = Number(form.winningProbabilityIfApproved);
  const valid = !drafts.isError && !reasonQuery.isError && !revisionQuery.isError &&
    quoteOptions.some(q => q.id === form.quoteId) && reasons.some(r => r.code === form.reasonCode) &&
    (selected?.subtotal === undefined ? pct >= 0.01 && pct <= 80 : estimate?.increasesDiscount) &&
    Number.isInteger(probability) && probability >= 1 && probability <= 100 &&
    form.reasonNotes.trim().length >= 10 && form.businessImpact.trim().length > 0;
  const createDrq = useMutation({
    mutationFn: async () => {
      if (!revision || !valid) throw new Error('Review the quote and commercial terms.');
      return apiClients.finance.post('/discount-requests', {
        ...form, requestedDiscountPercent: pct, winningProbabilityIfApproved: probability,
        reasonNotes: form.reasonNotes.trim(), businessImpact: form.businessImpact.trim(), quoteRevisionId: revision.id,
      });
    },
    onSuccess: () => {
      onCreated();
      setForm(blankRequest);
      setSearch('');
      void drafts.refetch();
    },
  });

  return (
    <CRMSidePanel title="Request a discount" description="Enter your estimate for this quote. The approver will review the reason and impact.">
      <div className="space-y-3">
        <label className="block text-xs font-bold uppercase tracking-wide text-on-surface-variant">
          Search drafts
          <input type="search" value={search} disabled={createDrq.isPending}
            onChange={e => { setSearch(e.target.value); setForm(blankRequest); createDrq.reset(); }}
            placeholder="Quote number or name" className="mt-1 h-10 w-full rounded-lg border border-outline-variant bg-surface px-3 text-sm normal-case" />
        </label>
        <label className="block text-xs font-bold uppercase tracking-wide text-on-surface-variant">
          Quote
          <select disabled={createDrq.isPending}
            value={form.quoteId}
            onChange={(e) => { setForm({ ...blankRequest, quoteId: e.target.value }); createDrq.reset(); }}
            className="mt-1 h-10 w-full rounded-lg border border-outline-variant bg-surface px-3 text-sm font-medium normal-case text-on-surface outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
          >
            {quoteOptions.length > 0 && <option value="">Select a draft quote</option>}
            {quoteOptions.map((quote) => (
              <option key={quote.id} value={quote.id}>
                {quote.quoteNumber ?? 'Draft'} · {quote.name}
              </option>
            ))}
            {quoteOptions.length === 0 ? (
              <option value="">{quoteMessage}</option>
            ) : null}
          </select>
        </label>
        {selected && Number.isFinite(subtotal) && <div className="rounded-md bg-surface-container-low p-3 text-sm" role="status">
          <p>Subtotal {selected.currency} {subtotal.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}</p>
          <p>Current discount {prior.toFixed(2)}%</p>
          {subtotal <= 0 ? <p>Price the quote before requesting a discount.</p>
            : estimate?.increasesDiscount ? <>
              <p>Requested discount {selected.currency} {estimate.discountAmount}</p>
              <p>Estimated net before tax {selected.currency} {estimate.net}</p>
            </> : <p>Enter a rate up to 80% that increases the discount by at least one minor unit.</p>}
        </div>}
        {initialQuoteId && form.quoteId && !selected && drafts.isSuccess && <p role="alert">This quote is no longer a draft in your scope.</p>}
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-bold uppercase tracking-wide text-on-surface-variant">
            Discount %
            <input
              value={form.requestedDiscountPercent}
              min="0.01" step="0.01"
              max="80"
              type="number"
              onChange={(e) => setForm((s) => ({ ...s, requestedDiscountPercent: e.target.value }))}
              className="mt-1 h-10 w-full rounded-lg border border-outline-variant px-3 text-sm normal-case"
            />
          </label>
          <label className="block text-xs font-bold uppercase tracking-wide text-on-surface-variant">
            Estimated win %
            <input
              value={form.winningProbabilityIfApproved}
              min="1"
              max="100"
              type="number"
              onChange={(e) => setForm((s) => ({ ...s, winningProbabilityIfApproved: e.target.value }))}
              className="mt-1 h-10 w-full rounded-lg border border-outline-variant px-3 text-sm normal-case"
            />
          </label>
        </div>
        <label className="block text-xs font-bold uppercase tracking-wide text-on-surface-variant">
          Reason
          <select
            value={form.reasonCode}
            onChange={(e) => setForm((s) => ({ ...s, reasonCode: e.target.value }))}
            className="mt-1 h-10 w-full rounded-lg border border-outline-variant bg-surface px-3 text-sm font-medium normal-case text-on-surface"
          >
            <option value="">Choose a reason</option>
            {reasons.map(reason => <option key={reason.code} value={reason.code}>{reason.label}</option>)}
          </select>
        </label>
        <textarea
          aria-label="Business reason" maxLength={2000}
          value={form.reasonNotes}
          onChange={(e) => setForm((s) => ({ ...s, reasonNotes: e.target.value }))}
          rows={3}
          placeholder="Business reason (at least 10 characters)"
          className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
        />
        <textarea aria-label="Business impact" maxLength={2000} rows={3}
          placeholder="Business impact if approved or declined"
          className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm"
          value={form.businessImpact} onChange={e => setForm(s => ({ ...s, businessImpact: e.target.value }))} />
        {reasonQuery.isError && <button type="button" onClick={() => void reasonQuery.refetch()}>Reasons unavailable. Retry</button>}
        <p className="text-xs">Approval follows your workspace policy.
          {form.quoteId && !revision && !revisionQuery.isLoading && ' No priced revision available. Reopen the quote and confirm pricing.'}</p>
        {drafts.isError && <button type="button" onClick={()=>void drafts.refetch()}>Reload draft quotes</button>}
        {createDrq.isError ? (
          <p className="rounded-lg bg-error-container p-2 text-xs font-semibold text-on-error-container">{createDrq.error.message}</p>
        ) : null}
        {createDrq.isSuccess ? (
          <p className="rounded-lg bg-success-container p-2 text-xs font-semibold text-on-success-container">
            Discount request sent for approval.
          </p>
        ) : null}
        <button
          type="button"
          onClick={() => createDrq.mutate()}
          disabled={!revision || !valid || createDrq.isPending}
          className="w-full rounded-lg bg-primary px-4 py-2 text-sm font-bold text-on-primary transition hover:bg-primary/90 disabled:opacity-60"
        >
          {createDrq.isPending ? 'Validating...' : 'Request approval'}
        </button>
      </div>
    </CRMSidePanel>
  );
}
