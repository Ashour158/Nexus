'use client';

import { FinanceAccess, FinanceDenied } from '@/components/finance/finance-access';
import { accessDenied } from '@/lib/access-denied';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { HierarchyWarning } from '@/components/finance/hierarchy-warning';

import { useOfferSummaries } from '@/components/finance/offer-followup';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { Archive, CheckCircle2, FileSignature, FileText, Hourglass } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePrompt } from '@/hooks/use-confirm';
import { Input } from '@/components/ui/input';
import { TableSkeleton } from '@/components/ui/skeleton';
import {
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
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';
import { ExportButton } from '@/components/export/ExportButton';
import {
  useArchivedQuotes,
  useDuplicateQuote,
  useQuotes,
  useRestoreQuote,
  useVoidQuote,
  type Quote,
} from '@/hooks/use-quotes';
import { useCustomerLabels } from '@/hooks/use-customer-labels';
import { CustomerLabel } from '@/components/finance/customer-label';
import { memberLabel } from '@/lib/member-label';
import { useUsers } from '@/hooks/use-users';
import { formatCurrency, formatDate } from '@/lib/format';
import { useAuthStore } from '@/stores/auth.store';

export default function QuotesPage(): JSX.Element {
  return <FinanceAccess permission="quotes:read" action="view quotes"><AuthorizedQuotesPage /></FinanceAccess>;
}

function AuthorizedQuotesPage(): JSX.Element {
  const uiLabel = useWorkspaceLabel();
  const { prompt, PromptDialog } = usePrompt();
  const [status, setStatus] = useState<Quote['status'] | ''>('');
  const [ownerId, selectOwner] = useState('');
  const tenant = useAuthStore(s => s.tenantId);
  const viewer = useAuthStore(s => s.userId);
  const ownerKey = tenant && viewer ? 'quotes-owner:' + tenant + ':' + viewer : '';
  const setOwnerId = (id: string) => {
    selectOwner(id);
    if (!ownerKey) return;
    try {
      if (id) sessionStorage.setItem(ownerKey, id);
      else sessionStorage.removeItem(ownerKey);
    } catch { /* Keep filtering available when browser storage is disabled. */ }
  };
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [view, setView] = useState<'active' | 'archived'>('active');
  const [isHydrated, setIsHydrated] = useState(false);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canUseStandaloneQuoteBuilder = hasPermission('quotes:create');

  const activeQuery = useQuotes({
    status: status || undefined,
    ownerId: ownerId.trim() || undefined,
    dateFrom: dateFrom ? new Date(dateFrom).toISOString() : undefined,
    dateTo: dateTo ? new Date(dateTo).toISOString() : undefined,
    page,
    limit: 25,
  });
  const archivedQuery = useArchivedQuotes(
    { ownerId: ownerId.trim() || undefined, page, limit: 25 },
    { enabled: view === 'archived' }
  );
  const query = view === 'archived' ? archivedQuery : activeQuery;

  const duplicateQuote = useDuplicateQuote();
  const voidQuote = useVoidQuote();
  const restoreQuote = useRestoreQuote();

  const rows = query.data?.data ?? [];
  const offerSummary = useOfferSummaries(view === 'active' ? rows : []);
  const total = query.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / 25));

  // Resolve linked account / contact / owner names so the table reads clearly
  // instead of showing truncated ids (finance quotes only carry ids).
  const accounts = useCustomerLabels('accounts', rows.map(q => q.accountId));
  const contacts = useCustomerLabels('contacts', rows.map(q => q.contactId));
  const usersQuery = useUsers({ limit: 100 });
  const owners = usersQuery.isError ? undefined : usersQuery.data?.data;
  const ownerName = useMemo(() => {
    const m = new Map<string, string>();
    for (const u of owners ?? []) {
      const r = u as { id: string; name?: string; firstName?: string; lastName?: string; email?: string };
      m.set(r.id, r.name || `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim() || r.email || 'Unavailable');
    }
    return m;
  }, [owners]);

  // Page-local status counts for the header metrics. Cheap enough (<=25 rows)
  // that memoizing would only add a dependency on a freshly-built array.
  const rowStats = {
    pendingApproval: rows.filter((q) => q.status === 'PENDING_APPROVAL').length,
    accepted: rows.filter((q) => q.status === 'ACCEPTED').length,
    draft: rows.filter((q) => q.status === 'DRAFT').length,
  };

  const statusOptions = useMemo(
    () => ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'VIEWED', 'ACCEPTED', 'CONVERTED', 'REJECTED', 'EXPIRED', 'VOID', 'SUPERSEDED'] as const,
    []
  );

  useEffect(() => {
    try {
      selectOwner(ownerKey ? sessionStorage.getItem(ownerKey) || '' : '');
    } catch { selectOwner(''); }
    setIsHydrated(true);
  }, [ownerKey]);

  if (accessDenied(query.error)) return <FinanceDenied action="view quotes" />;
  if (!isHydrated) {
    return (
      <CRMModuleShell className="space-y-6">
        <CRMTableShell>
          <TableSkeleton rows={8} cols={10} />
        </CRMTableShell>
      </CRMModuleShell>
    );
  }

  return (
    <CRMModuleShell className="space-y-6">
      <CRMPageHeader
        eyebrow={uiLabel("Commercial")}
        icon={FileSignature}
        title={uiLabel("Quotes")}
        description={uiLabel("Review pricing, approvals and delivery status.")}
        badges={
          view === 'archived' ? (
            <span className="rounded-lg bg-surface-container-high px-3 py-2 text-xs font-semibold text-on-surface-variant">
              {uiLabel("Archived quotes · Restore resets the quote to draft and clears prior approvals")}
            </span>
          ) : null
        }
        actions={
          <>
            {!query.isError && view === 'active' && hasPermission('data:export') && <ExportButton module="quotes" visible={rows} filters={{ status, ownerId,
              dateFrom: dateFrom ? new Date(dateFrom).toISOString() : undefined,
              dateTo: dateTo ? new Date(dateTo).toISOString() : undefined }} />}
            <SavedViewsControl
              entityType="quote"
              currentFilters={{ status, ownerId, dateFrom, dateTo }}
              onApply={(f) => {
                setStatus(typeof f.status === 'string' ? (f.status as Quote['status'] | '') : '');
                setOwnerId(typeof f.ownerId === 'string' ? f.ownerId : '');
                setDateFrom(typeof f.dateFrom === 'string' ? f.dateFrom : '');
                setDateTo(typeof f.dateTo === 'string' ? f.dateTo : '');
                setPage(1);
              }}
            />
            <Link className="self-center text-sm text-primary underline" href="/discount-requests">{uiLabel("Discount Requests")}</Link>
            {hasPermission('quotes:update') && <Link className="self-center text-sm text-primary underline" href="/settings/quote-automation#templates">{uiLabel("Quote templates")}</Link>}
            {canUseStandaloneQuoteBuilder && <Link className="self-center text-sm text-primary underline" href="/rfqs">{uiLabel("Start from RFQ")}</Link>}
            {canUseStandaloneQuoteBuilder ? (
              <Link className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary" href="/quotes/new">{uiLabel("New quote")}</Link>
            ) : <span className="text-xs">{uiLabel("Ask an administrator for quote creation access.")}</span>}
          </>
        }
        metrics={
          query.isError ? <p role="status">Totals unavailable</p> : <CRMMetricGrid>
            <CRMMetricCard icon={FileText} label={uiLabel("Total quotes")} value={total} note="matching filters" />
            <CRMMetricCard icon={Hourglass} label={uiLabel("Pending approval")} value={rowStats.pendingApproval} note="on this page" tone="amber" />
            <CRMMetricCard icon={CheckCircle2} label={uiLabel("Accepted")} value={rowStats.accepted} note="on this page" tone="emerald" />
            <CRMMetricCard icon={Archive} label={uiLabel("Drafts")} value={rowStats.draft} note="on this page" tone="slate" />
          </CRMMetricGrid>
        }
      />

      {query.data?.hierarchyUnavailable && <HierarchyWarning retry={() => void query.refetch()} />}
      <CRMToolbar>
        <CRMSegmentedControl
          value={view}
          onChange={(next) => {
            setView(next);
            setPage(1);
          }}
          options={[
            { value: 'active' as const, label: 'Active', icon: FileText },
            { value: 'archived' as const, label: 'Archived', icon: Archive },
          ]}
        />

        <div className="grid w-full gap-3 md:grid-cols-4 xl:max-w-3xl">
          <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            <span>{uiLabel("Status")}</span>
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as Quote['status'] | '');
                setPage(1);
              }}
              className="h-10 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm normal-case text-on-surface outline-none transition focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
            >
              <option value="">{uiLabel("All")}</option>
              {statusOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            <span>{uiLabel("Owner")}</span>
            <select aria-label={uiLabel("Filter by owner")} value={ownerId}
              className="h-10 w-full min-w-0 rounded-lg border border-outline-variant bg-surface px-2"
              onChange={e => { setOwnerId(e.target.value); setPage(1); }}>
              <option value="">{uiLabel("All owners")}</option>
              {ownerId && !ownerName.has(ownerId) && <option value={ownerId}>{uiLabel("Unavailable")}</option>}
              {owners?.map(u => (
                <option key={u.id} value={u.id}>
                  {memberLabel(u)}
                </option>
              ))}
            </select>
            {usersQuery.isError && <span role="alert">Owner directory unavailable.</span>}
          </label>

          <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            <span>{uiLabel("Date from")}</span>
            <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
          </label>

          <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            <span>{uiLabel("Date to")}</span>
            <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
          </label>
        </div>
      </CRMToolbar>

      <CRMTableShell>
        {query.isLoading ? (
          <TableSkeleton rows={8} cols={10} />
        ) : query.isError ? (
          <div className="p-5">
            <CRMErrorState
              title={uiLabel("Unable to load quotes")}
              description={uiLabel("The finance service did not respond. Try again in a moment.")}
            />
          </div>
        ) : rows.length === 0 ? (
          <CRMEmptyState
            icon={FileSignature}
            title={uiLabel("No quotes found")}
            description={uiLabel("No quotes match the current filters. Adjust the status, owner, or date range.")}
          />
        ) : (
          <table className="min-w-full text-sm">
            <thead className="bg-surface-container-low text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-3 py-2 text-start">{uiLabel("Quote #")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Account")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Contact")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Status")}</th>
                <th className="px-3 py-2 text-end">{uiLabel("Total")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Approval")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Valid Until")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Owner")}</th>
                <th className="px-3 py-2 text-start">{uiLabel("Created")}</th>
                <th className="px-3 py-2 text-end">{uiLabel("Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((q) => (
                <tr key={q.id} className="border-t border-outline-variant">
                  <td className="px-3 py-2 font-medium">
                    <Link href={`/quotes/${q.id}`} className="font-semibold text-primary hover:underline">
                      {q.quoteNumber || q.id.slice(0, 8)}
                    </Link>
                  </td>
                  <td className="px-3 py-2">
                    <CustomerLabel collection="accounts" labels={accounts} id={q.accountId} />
                  </td>
                  <td className="px-3 py-2">
                    <CustomerLabel collection="contacts" labels={contacts} id={q.contactId} />
                  </td>
                  <td className="px-3 py-2">
                    <StatusPill status={q.status} />
                    {offerSummary(q.id)}
                  </td>
                  <td className="px-3 py-2 text-end">{formatCurrency(q.total, q.currency)}</td>
                  <td className="px-3 py-2"><ApprovalCell quote={q} /></td>
                  <td className="px-3 py-2">{formatDate(q.expiresAt ?? q.validUntil)}</td>
                  <td className="px-3 py-2">{ownerName.get(q.ownerId) || 'Unavailable'}</td>
                  <td className="px-3 py-2">{formatDate(q.createdAt)}</td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-1">
                      {view === 'archived' ? (
                        hasPermission('quotes:update') && <Button type="button" variant="secondary" onClick={() => restoreQuote.mutate(q.id)} isLoading={restoreQuote.isPending}>
                          {uiLabel("Restore as draft")}
                        </Button>
                      ) : (
                        <>
                          {['DRAFT','APPROVED','PENDING_APPROVAL'].includes(q.status) && (
                            <Link className="self-center px-2 text-primary underline" href={'/quotes/' + q.id}>{uiLabel("Review next step")}</Link>
                          )}
                          {hasPermission('quotes:create') && <Button type="button" variant="secondary" onClick={() => duplicateQuote.mutate(q.id)}>
                            {uiLabel("Duplicate")}
                          </Button>}
                          {hasPermission('quotes:update') && ['DRAFT', 'SENT', 'VIEWED'].includes(q.status) && <Button
                            type="button"
                            variant="destructive"
                            onClick={async () => {
                              const reason = await prompt('Reason for voiding and archiving this quote. Restoring later will create a new draft revision.', 'Void and archive quote');
                              if (reason) voidQuote.mutate({ id: q.id, reason });
                            }}
                          >
                            {uiLabel("Void & archive")}
                          </Button>}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CRMTableShell>

      {PromptDialog}
      {!query.isError && <footer className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-outline-variant bg-surface px-4 py-3 text-sm shadow-card">
        <p className="text-on-surface-variant">
          {rows.length} {uiLabel("shown /")} {total} {uiLabel("total")}
        </p>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            {uiLabel("Previous")}
          </Button>
          <span className="text-on-surface-variant">
            {uiLabel("Page")} {page} / {totalPages}
          </span>
          <Button
            type="button"
            variant="secondary"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            {uiLabel("Next")}
          </Button>
        </div>
      </footer>}
    </CRMModuleShell>
  );
}

function ApprovalCell({ quote }: { quote: Quote }) {
  const uiLabel = useWorkspaceLabel();
  const q = quote as { requiredApprovalLevel?: number; approvalLevel?: number; approvalRequired?: boolean };
  const req = q.requiredApprovalLevel ?? 0;
  const cur = q.approvalLevel ?? 0;
  if (!req && !q.approvalRequired) return <span className="text-xs text-on-surface-variant">—</span>;
  if (req && cur >= req) {
    return <CRMStatusBadge tone="emerald">{uiLabel("Approved")}</CRMStatusBadge>;
  }
  return <CRMStatusBadge tone="amber">{req ? `L${cur}/${req} pending` : 'Pending'}</CRMStatusBadge>;
}

const QUOTE_STATUS_TONES: Record<Quote['status'], 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate'> = {
  DRAFT: 'slate',
  SENT: 'blue',
  ACCEPTED: 'emerald',
  REJECTED: 'rose',
  EXPIRED: 'amber',
  VOID: 'slate',
  PENDING_APPROVAL: 'amber',
  APPROVED: 'emerald',
  VIEWED: 'orange',
  CONVERTED: 'blue',
  SUPERSEDED: 'slate',
};

function StatusPill({ status }: { status: Quote['status'] }) {
  return <CRMStatusBadge tone={QUOTE_STATUS_TONES[status] ?? 'slate'}>{status}</CRMStatusBadge>;
}
