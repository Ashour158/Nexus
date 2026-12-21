'use client';

import { HierarchyWarning } from '@/components/finance/hierarchy-warning';
import Link from 'next/link';
import { isAxiosError } from 'axios';
import { useDealFinance } from '@/hooks/use-deal-finance';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate } from '@/lib/format';

type LedgerRow = {
  id: string; dealId: string; quoteNumber?: string; orderNumber?: string; version?: number;
  status: string; total?: string; totalAmount?: string; currency: string; updatedAt: string;
};

export function CommercialTab({ kind, dealId }: { kind: 'quotes' | 'orders'; dealId: string }) {
  const query = useDealFinance<LedgerRow>(kind, dealId);
  const title = kind === 'quotes' ? 'Quotes' : 'Orders';
  if (query.isError) {
    const denied = isAxiosError(query.error) && query.error.response?.status === 403;
    return <div role="alert" className="rounded-lg border border-warning/30 p-4">
      {denied ? 'You do not have permission to view these ' + kind + '.' : 'Finance could not load ' + kind + '.'}
      <button className="ml-2 underline" onClick={() => void query.refetch()}>Retry</button>
    </div>;
  }
  if (!query.data) return <Skeleton className="h-32" />;
  const rows = query.data.data;
  if (!rows.length && query.data.hierarchyUnavailable) return <HierarchyWarning retry={() => void query.refetch()} />;
  if (rows.length === 0) return <EmptyState icon="table" title={`No ${title.toLowerCase()}`} description={`${title} linked to this deal will appear here.`} />;
  return (
    <div className="overflow-hidden rounded-xl border border-outline-variant bg-surface">
      {query.data.hierarchyUnavailable && <HierarchyWarning retry={() => void query.refetch()} />}
      <div className="border-b border-outline-variant p-4">
        <h3 className="text-sm font-semibold text-on-surface">{title} ({rows.length})</h3>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-surface-container-low text-xs uppercase tracking-wider text-on-surface-variant">
            <tr>
              <th className="px-4 py-3">Reference</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Total</th>
              <th className="px-4 py-3">Updated</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant">
            {rows.map(row => (
              <tr key={row.id}>
                <td className="px-4 py-3 font-medium text-on-surface">
                  <Link className="text-primary underline" href={'/' + kind + '/' + encodeURIComponent(row.id)}>
                    {row.quoteNumber ?? row.orderNumber ?? row.id}
                  </Link>
                  {row.version != null && <span> · Rev {row.version}</span>}
                </td>
                <td className="px-4 py-3">{String(row.status ?? '-')}</td>
                <td className="px-4 py-3">{row.total == null && row.totalAmount == null ? 'Unavailable' : [row.total ?? row.totalAmount, row.currency].join(' ')}</td>
                <td className="px-4 py-3 text-on-surface-variant">{row.updatedAt ? formatDate(String(row.updatedAt)) : '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
