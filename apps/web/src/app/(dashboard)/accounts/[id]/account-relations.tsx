import Link from 'next/link';
import { apiClients } from '@/lib/api-client';
import { collectPages } from '@/lib/collect-pages';
import { formatDate } from '@/lib/format';

type Kind = 'contracts' | 'tickets';
interface Relation {
  id: string;
  accountId: string;
  status: string;
  number?: string | number;
  subject?: string;
  name?: string;
  contractNumber?: string;
  endDate?: string | null;
  priority?: string;
  ownerId?: string;
  assigneeId?: string;
}

export async function loadAccountRelations(accountId: string, kind: Kind, signal: AbortSignal) {
  const result = await collectPages<Relation>(async page => {
    const options = { params: { accountId, page, limit: 50 }, signal };
    const slice = kind === 'tickets'
      ? await apiClients.tickets.getListPage<Relation>('/tickets', options)
      : await apiClients.finance.get<import('@nexus/shared-types').PaginatedResult<Relation>>('/contracts', options);
    if (slice.page !== page || slice.data.some(row => row.accountId !== accountId)) {
      throw new Error('Inconsistent account results');
    }
    return slice;
  }, signal);
  return result.data;
}

export function AccountRelations({ kind, query, users }: {
  kind: Kind;
  query: { isLoading: boolean; isError: boolean; data?: Relation[]; refetch: () => Promise<unknown> };
  users: { id: string; firstName?: string | null; lastName?: string | null; email?: string }[];
}) {
  if (query.isError) return <button type="button" className="p-4 underline" onClick={() => void query.refetch()}>
    Could not load {kind}. Retry
  </button>;
  if (query.isLoading) return <p role="status" className="p-4">Loading {kind}…</p>;
  if (!query.data?.length) return <p className="p-4">No {kind} linked to this account.</p>;
  const names = new Map(users.map(u => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email]));
  const tickets = kind === 'tickets';
  return <div className="overflow-x-auto">
    <table className="w-full text-left text-sm">
      <caption className="text-left py-3 text-on-surface-variant">{query.data.length} {kind}</caption>
      <thead className="text-on-surface-variant"><tr>
        <th className="p-2">{tickets ? 'Support ticket' : 'Contract'}</th><th>Status</th>
        <th>{tickets ? 'Priority' : 'End date'}</th><th>{tickets ? 'Assignee' : 'Owner'}</th>
      </tr></thead>
      <tbody>{query.data.map(row => {
        const owner = tickets ? row.assigneeId : row.ownerId;
        const id = encodeURIComponent(row.id);
        return <tr key={row.id} className="border-t border-outline-variant">
          <td className="p-2">
            <Link className="font-medium text-primary hover:underline" href={tickets ? '/tickets/' + id : '/contracts?contractId=' + id}>
              {tickets ? row.subject || 'Ticket' : row.name || 'Contract'}
            </Link>
            <span className="ml-2 text-xs text-on-surface-variant">{tickets ? row.number : row.contractNumber}</span>
          </td>
          <td>{row.status.replaceAll('_', ' ')}</td>
          <td>{tickets ? row.priority : row.endDate ? formatDate(row.endDate) : '—'}</td>
          <td>{owner ? names.get(owner) || 'Unavailable' : 'Unassigned'}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
