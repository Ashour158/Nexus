'use client';
import { OfferFollowUp, deliveryAction, deliveryException, deliveryState, type DeliveryReceipt } from './offer-followup';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { PaginatedResult } from '@nexus/shared-types';
import { collectPages } from '@/lib/collect-pages';
import { apiClients } from '@/lib/api-client';
import type { Quote } from '@/hooks/use-quotes';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';

type Actions = { allowed: string[]; blocked: Record<string,string>; signaturePending: boolean; version: number };
type Contact = { id: string; accountId?: string; firstName?: string; lastName?: string; email?: string };

export function useQuoteActions(quote?: Quote, document?: string, envelope?: string) {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const query = useQuery({
    queryKey: ['quotes', 'actions', tenant, actor, quote?.id, quote?.version, document, envelope],
    enabled: !!actor && !!quote && tenant === quote.tenantId,
    queryFn: () => apiClients.finance.get<Actions>('/quotes/' + quote!.id + '/actions'),
    retry: false,
  });
  const current = query.data?.version === quote?.version ? query.data : undefined;
  return { allowed: current?.allowed ?? [], blocked: current?.blocked ?? {}, signaturePending: current?.signaturePending,
    unavailable: query.isError || (!!query.data && !current), refresh: query.refetch };
}

export function QuoteHandoff({ quote, actions }: { quote: Quote; actions: ReturnType<typeof useQuoteActions> }) {
  const can = useAuthStore(s => s.hasPermission);
  const qc = useQueryClient();
  const actor = useAuthStore(s => s.userId);
  const tenant = useAuthStore(s => s.tenantId);
  const [buyer, setBuyer] = useState('');
  const [filter, setFilter] = useState('');
  const missing = !quote.contactId && quote.status === 'DRAFT' && can('quotes:update') && tenant === quote.tenantId && !!actor;
  const buyers = useQuery({
    queryKey: ['quote-buyers', tenant, actor, quote.accountId], enabled: !!quote.accountId && missing && can('contacts:read'),
    retry: false,
    queryFn: ({ signal }) => collectPages<Contact>(page => apiClients.crm.get<PaginatedResult<Contact>>(
      '/contacts', { params: { accountId: quote.accountId, page, limit: 100 }, signal }), signal),
  });
  const contacts = buyers.data?.data.filter(c => c.accountId === quote.accountId) ?? [];
  const matches = contacts.filter(c => [c.firstName, c.lastName, c.email].join(' ').toLowerCase().includes(filter.trim().toLowerCase()));
  const selected = matches.find(c => c.id === buyer);
  const sent = ['SENT','VIEWED'].includes(quote.status);
  const track = quote.status !== 'SUPERSEDED' && (sent || Boolean(quote.sentAt));
  const path = '/quote-delivery/' + quote.id;
  const [openedAt] = useState(Date.now);
  const receipt = useQuery({
    queryKey: ['quotes', 'delivery', quote.tenantId, actor, quote.id, quote.version], enabled: track,
    retry: false,
    queryFn: async ({ signal }) => {
      const data = await apiClients.comms.get<DeliveryReceipt>(path, { signal });
      return { ...data, ...deliveryState(data, quote.sentAt, openedAt) };
    },
    refetchInterval: query => sent && !query.state.error ? query.state.data?.poll ?? false : false,
  });
  const change = useMutation({
    mutationFn: async (action: 'assign' | 'submit' | 'retry') => {
      if (action === 'assign') {
        if (!selected || !missing || !can('contacts:read') || buyers.isError) throw new Error('Choose a current buyer for this account.');
        await apiClients.finance.patch('/quotes/' + quote.id, { contactId: selected.id });
      }
      if (action === 'submit') await apiClients.finance.post('/cpq/transitions', {
        entity: 'quote', entityId: quote.id, action: 'SUBMIT_FOR_APPROVAL', idempotencyKey: crypto.randomUUID(), payload: {},
      });
      if (action === 'retry') await apiClients.comms.post(path, {});
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['quotes'] }),
  });
  const email: DeliveryReceipt | undefined = receipt.isError ? { status: 'UNAVAILABLE' } : receipt.data;
  const needsCheck = ['DISABLED', 'UNAVAILABLE', 'STALE'].includes(email?.status ?? '');
  const failed = sent && deliveryException(email?.status);
  const owner = useQuery({
    queryKey: ['users', 'quote-owner', quote.tenantId, actor, quote.ownerId],
    enabled: failed && !!quote.ownerId && actor !== quote.ownerId && can('users:read'),
    queryFn: () => apiClients.auth.get<{ firstName: string; lastName: string }>('/users/' + encodeURIComponent(quote.ownerId)),
    retry: false,
  });
  const assignee = actor && actor === quote.ownerId ? 'You' : owner.data ? [owner.data.firstName, owner.data.lastName].join(' ') : quote.ownerId ? 'Quote owner' : 'Unassigned';
  const next = quote.status === 'SUPERSEDED' ? 'This offer was superseded. Do not follow up on this version.'
    : sent ? (receipt.isLoading ? 'Checking delivery…' : deliveryAction(email?.status))
    : actions.signaturePending ? 'Complete or void the open signature request before conversion.'
    : quote.status === 'PENDING_APPROVAL' ? (quote.approvalStatus === 'REQUEST_FAILED' ? 'Approval routing failed. Retry submission.' : 'Waiting for a reviewer.')
    : quote.status === 'ACCEPTED' ? actions.blocked.CONVERT_TO_ORDER ?? 'Buyer accepted. Convert to an order.'
    : missing ? 'Select the buyer before submitting this offer.'
    : quote.status === 'DRAFT' && quote.approvalRequired ? 'Submit this revision for approval.'
    : ['DRAFT','APPROVED'].includes(quote.status) ? actions.blocked.SEND_TO_CUSTOMER ?? 'Review the package and buyer before sending.'
    : 'No further sales action required.';
  return <section className="space-y-2 rounded-lg border border-outline-variant bg-surface p-4">
    {!(sent && needsCheck) && <p className={failed ? 'text-sm font-medium text-error' : 'text-sm font-medium'}>{next}</p>}
    {failed && <p>Delivery owner · {assignee}</p>}
    {sent && actions.signaturePending && <p>Complete or void the open signature request before conversion.</p>}
    {actions.unavailable && <button className="underline" onClick={() => void qc.invalidateQueries({ queryKey: ['quotes'] })}>Refresh quote and available actions</button>}
    {quote.contactId && <Link className="block text-primary underline" href={'/contacts/' + quote.contactId}>Review buyer contact</Link>}
    {missing && (!can('contacts:read') ? <p role="status">Ask a teammate with contact access to assign the buyer.</p>
      : buyers.isError ? <p role="alert">Unable to load all account contacts. <button type="button" className="underline" onClick={() => void buyers.refetch()}>Retry contacts</button></p>
      : buyers.isLoading ? <p role="status">Loading account contacts…</p>
      : !contacts.length ? <p role="status">No visible contacts on this account. {can('contacts:create') && <Link className="underline" href="/contacts/new">Create a contact</Link>}</p>
      : <div className="flex flex-wrap gap-2">
      <input type="search" className="rounded border p-2" aria-label="Find quote buyer" placeholder="Name or email"
        value={filter} onChange={e => { setFilter(e.target.value); setBuyer(''); }} />
      <select aria-label="Quote buyer" className="rounded border p-2" value={selected?.id ?? ''} onChange={e => setBuyer(e.target.value)}>
        <option value="">Choose an account contact</option>
        {matches.map(c => <option value={c.id} key={c.id}>{c.firstName} {c.lastName} · {c.email ?? 'No email'}</option>)}
      </select>
      {!matches.length && <p role="status">No matching contacts.</p>}
      <Button disabled={!selected || change.isPending || buyers.isFetching} onClick={() => change.mutate('assign')}>Save buyer</Button>
    </div>)}
    {quote.contactId && can('quotes:update') && actions.allowed.includes('SUBMIT_FOR_APPROVAL') &&
      <Button disabled={change.isPending} onClick={() => change.mutate('submit')}>Submit for approval</Button>}
    {quote.status === 'PENDING_APPROVAL' && <Link className="block text-primary underline" href="/approvals">Open approvals</Link>}
    {track && <div role="status" className="space-y-2 text-sm">
      <p className={needsCheck ? 'font-medium text-error' : undefined}>{needsCheck ? deliveryAction(email?.status)
        : email?.status === 'FAILED' ? 'Email failed. ' + (email.errorMessage ?? '')
        : email?.status === 'HELD' ? 'Eligibility check unavailable. No email sent.'
        : email?.status === 'SUPPRESSED' ? 'Recipient not eligible. No email sent.'
        : email?.status === 'DELIVERED' ? 'Delivered to ' + email.to
        : email?.status === 'SENT' ? 'Accepted by outbound mail service for ' + email.to
        : email?.status === 'QUEUED' ? 'Email queued for ' + email.to
        : email?.status === 'PROCESSING' ? 'Sending email…' : 'Waiting for the mail queue.'}</p>
      {sent && email?.status === 'FAILED' && can('quotes:send') && <Button disabled={change.isPending} onClick={() => change.mutate('retry')}>Retry email</Button>}
      <button className="ml-2 underline" disabled={receipt.isFetching} onClick={() => void receipt.refetch()}>Check delivery</button>
    </div>}
    {sent && <OfferFollowUp key={quote.id} quote={quote} />}
    {change.error && <p role="alert">{change.error.message}</p>}
  </section>;
}
