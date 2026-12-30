'use client';

import { accessDenied } from '@/lib/access-denied';
import { currencyDigits } from '@/lib/currency';

import Link from 'next/link';
import { useEffect, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleDollarSign, FileSpreadsheet, Receipt, Wallet } from 'lucide-react';
import { apiClients } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { TableSkeleton } from '@/components/ui/skeleton';
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';
import { ExportButton } from '@/components/export/ExportButton';
import {
  CRMEmptyState,
  CRMErrorState,
  CRMFilterPills,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';
import { formatCurrency, formatDate } from '@/lib/format';
import { useAuthStore } from '@/stores/auth.store';
import { useConfirm } from '@/hooks/use-confirm';
import { notify } from '@/lib/toast';

const PAGE_SIZE = 25;

interface CurrencyBalance {
  currency: string;
  collected: string;
  outstanding: string;
}

interface Invoice {
  id: string;
  invoiceNumber: string;
  accountId: string;
  status: 'DRAFT' | 'SENT' | 'PAID' | 'VOID' | 'OVERDUE' | 'PARTIAL' | 'UNCOLLECTIBLE';
  paidAmount: string | null;
  outstandingAmount: string;
  subtotal: string;
  taxAmount: string;
  accountName?: string | null;
  issuerName?: string | null;
  total: string;
  currency: string;
  dueDate: string | null;
  paidAt: string | null;
  createdAt: string;
}

type BadgeTone = 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate';

const STATUS_TONES: Record<string, BadgeTone> = {
  DRAFT: 'slate',
  SENT: 'blue',
  PARTIAL: 'amber',
  UNCOLLECTIBLE: 'rose',
  PAID: 'emerald',
  VOID: 'slate',
  OVERDUE: 'rose',
};

const STATUS_FILTERS = ['ALL', 'DRAFT', 'SENT', 'PARTIAL', 'PAID', 'OVERDUE', 'UNCOLLECTIBLE', 'VOID'] as const;

export default function InvoicesPage(): JSX.Element {
  const canRead = useAuthStore(s => s.hasPermission('invoices:read'));
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const canInvoiceOrder = useAuthStore(s => s.hasPermission('quotes:read') && s.hasPermission('invoices:create'));
  const canExport = useAuthStore(s => s.hasPermission('data:export'));
  const canUpdate = useAuthStore(s => s.hasPermission('invoices:update'));
  const { confirm, ConfirmDialog } = useConfirm();
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  const [page, setPage] = useState(1);
  const applyFilter = (status: string) => {
    setPage(1);
    setStatusFilter(status);
  };
  const invoicesQuery = useQuery({
    enabled: canRead,
    queryKey: ['invoices', 'list', 'balances', tenant, user, statusFilter, page],
    queryFn: () =>
      apiClients.finance.get<{ data: Invoice[]; total: number; balances?: CurrencyBalance[] }>('/invoices', {
        params: { status: statusFilter === 'ALL' ? undefined : statusFilter, page, limit: PAGE_SIZE },
      }),
  });

  const markPaid = useMutation({
    mutationFn: (id: string) =>
      apiClients.finance.post(`/invoices/${id}/mark-paid`, {}),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['invoices'] });
      notify.success('Invoice marked as paid');
    },
    onError: () => {
      notify.error('Failed to mark invoice paid');
    },
  });

  const sendInvoice = useMutation({
    mutationFn: (id: string) =>
      apiClients.finance.post(`/invoices/${id}/send`, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['invoices'] });
      notify.success('Invoice issued. Customer delivery is unconfirmed.');
    },
    onError: () => {
      notify.error('Issue result unconfirmed. Check the invoice status before retrying.');
    },
  });

  const invoices = invoicesQuery.data?.data ?? [];
  const total = invoicesQuery.data?.total ?? 0;

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  useEffect(() => {
    if (invoicesQuery.data && page > pages) setPage(pages);
  }, [invoicesQuery.data, page, pages]);
  if (!canRead || accessDenied(invoicesQuery.error)) {
    return <main className="p-6"><h1>Invoices</h1><p role="alert">You need permission to view invoices. Ask your workspace administrator for access.</p></main>;
  }
  const balances = invoicesQuery.data?.balances;
  function metric(field: 'outstanding' | 'collected') {
    if (!balances?.length) return total ? 'Unavailable' : '—';
    return balances.map((b) => b.currency + ' ' + Number(b[field]).toLocaleString('en-US', {
      minimumFractionDigits: currencyDigits(b.currency), maximumFractionDigits: currencyDigits(b.currency),
    })).join(' · ');
  }

  return (
    <CRMModuleShell className="space-y-6">
      {ConfirmDialog}
      <CRMPageHeader
        eyebrow="Billing"
        icon={Receipt}
        title="Invoices"
        description="Track billing documents from draft through collection, and act on what is outstanding."
        actions={
          <>
            {canInvoiceOrder && <Link className="rounded bg-primary px-3 py-2 text-sm text-on-primary" href="/orders">Invoice an order</Link>}
            <Link className="text-sm font-semibold text-primary" href="/invoices/settlement">Credit &amp; settlement</Link>
             {!invoicesQuery.isError && canExport && <ExportButton module="invoices" visible={invoices} filters={{ status: statusFilter === 'ALL' ? undefined : statusFilter }} />}
            <SavedViewsControl
              entityType="invoice"
              currentFilters={{ status: statusFilter }}
              onApply={(f) => applyFilter(typeof f.status === 'string' ? f.status : 'ALL')}
            />
          </>
        }
        metrics={
          invoicesQuery.isError ? <p role="status">Totals unavailable</p> : <CRMMetricGrid>
            <CRMMetricCard
              icon={Wallet}
              label="Outstanding"
              value={metric('outstanding')}
              note="issued, partial and overdue"
              tone="amber"
            />
            <CRMMetricCard
              icon={CircleDollarSign}
              label="Collected"
              value={metric('collected')}
              note="includes partial payments"
              tone="emerald"
            />
            <CRMMetricCard
              icon={FileSpreadsheet}
              label="Total invoices"
              value={invoicesQuery.data ? total : '—'}
              note={statusFilter === 'ALL' ? 'all statuses' : `status ${statusFilter}`}
            />
          </CRMMetricGrid>
        }
      />

      <CRMToolbar>
        <CRMFilterPills
          value={statusFilter}
          options={STATUS_FILTERS.map((s) => ({ value: s as string, label: s === 'SENT' ? 'Issued' : s }))}
          onChange={applyFilter}
        />
      </CRMToolbar>

      <CRMTableShell>
        {invoicesQuery.isLoading ? (
          <TableSkeleton rows={8} cols={7} />
        ) : invoicesQuery.isError ? (
          <div className="p-5">
            <CRMErrorState
              title="Unable to load invoices"
              description="The billing service did not respond. Try again in a moment."
            />
          </div>
        ) : invoices.length === 0 ? (
          <CRMEmptyState
            icon={Receipt}
            title="No invoices found"
            description={
              statusFilter === 'ALL'
                ? 'Open a confirmed order to create its invoice. Check the draft before issuing it.'
                : `No invoices with status ${statusFilter}. Try a different filter.`
            }
          />
        ) : (
          <table className="w-full min-w-[880px] text-sm">
            <thead className="bg-surface-container-low text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-4 py-3">Invoice #</th>
                <th className="px-4 py-3">Account</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Total</th>
                <th className="px-4 py-3">Due Date</th>
                <th className="px-4 py-3">Created</th>
                <th className="px-4 py-3 text-end">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {invoices.map((inv) => (
                <tr key={inv.id} className="hover:bg-surface-container-low">
                  <td className="px-4 py-3 font-mono text-xs font-medium text-on-surface">
                    <Link href={`/invoices/${inv.id}`} className="text-primary hover:underline">{inv.invoiceNumber}</Link>
                    {inv.status === 'DRAFT' && <div className="text-xs text-amber-800">
                      {!inv.issuerName && 'Missing issuer. '}{!Number(inv.taxAmount) && 'Verify zero tax.'}
                    </div>}
                  </td>
                  <td className="px-4 py-3 font-mono text-[11px] text-on-surface-variant">
                    {inv.accountName || 'Customer unavailable'}
                  </td>
                  <td className="px-4 py-3">
                    <CRMStatusBadge tone={STATUS_TONES[inv.status] ?? 'slate'}>{inv.status === 'SENT' ? 'Issued' : inv.status}</CRMStatusBadge>
                  </td>
                  <td className="px-4 py-3 font-semibold text-on-surface">
                    {formatCurrency(inv.total, inv.currency)}
                    {inv.status === 'PARTIAL' && (
                      <p className="text-xs font-normal text-on-surface-variant">
                        {formatCurrency(inv.outstandingAmount, inv.currency)} due
                      </p>
                    )}
                  </td>
                  <td className={`px-4 py-3 text-sm ${inv.status === 'OVERDUE' ? 'font-semibold text-error' : 'text-on-surface-variant'}`}>
                    {inv.dueDate ? formatDate(inv.dueDate) : '—'}
                  </td>
                  <td className="px-4 py-3 text-on-surface-variant">{formatDate(inv.createdAt)}</td>
                  <td className="px-4 py-3 text-end">
                    <div className="inline-flex gap-1">
                      {canUpdate && inv.status === 'DRAFT' && (
                        <Button
                          variant="secondary"
                          onClick={async () => {
                            const warning = [
                              !inv.issuerName && 'No issuing entity configured. Check Legal Entities.',
                              !Number(inv.taxAmount) && 'No tax applied. Check tax settings or verify exemption.',
                            ].filter(Boolean).join(' ');
                            if (!warning || await confirm({ title: 'Issue invoice?', message: warning, confirmLabel: 'Issue anyway', danger: true })) {
                              sendInvoice.mutate(inv.id);
                            }
                          }}
                          disabled={sendInvoice.isPending}
                        >
                          Issue invoice
                        </Button>
                      )}
                      {canUpdate && ['SENT', 'OVERDUE', 'PARTIAL'].includes(inv.status) && (
                        <Button
                          variant="primary"
                          onClick={async () => {
                            const remaining = formatCurrency(inv.outstandingAmount, inv.currency);
                            if (await confirm({
                              message: 'Record a receipt of ' + remaining + ' for ' + inv.invoiceNumber + '?',
                              title: 'Mark Paid', confirmLabel: 'Record receipt', danger: false,
                            })) {
                              markPaid.mutate(inv.id);
                            }
                          }}
                          disabled={markPaid.isPending}
                        >
                          Mark Paid
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CRMTableShell>
      {pages > 1 && (
        <nav aria-label="Invoice pages" className="flex items-center justify-between gap-2 text-sm">
          <span>Page {page} of {pages}</span>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
            <Button variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        </nav>
      )}
    </CRMModuleShell>
  );
}
