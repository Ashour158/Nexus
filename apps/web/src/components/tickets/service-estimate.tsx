'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

type RecordLink = { id: string; status: string };
type Estimate = { linked: false } | {
  linked: true;
  quote: RecordLink & { quoteNumber: string; total: string; currency: string };
  order?: RecordLink & { orderNumber: string } | null;
  approvedAt?: string | null;
  invoice?: RecordLink & {
    invoiceNumber: string; total: string; paidAmount: string | null; creditedAmount: string;
  } | null;
};

export function ServiceEstimatePanel({ ticketId }: { ticketId: string }) {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const read = useAuthStore(s => s.hasPermission('tickets:read') && s.hasPermission('quotes:read'));
  const create = useAuthStore(s => s.hasPermission('quotes:create'));
  const invoices = useAuthStore(s => s.hasPermission('invoices:read'));
  const query = useQuery({
    queryKey: ['service-estimate', tenant, actor, ticketId, read, invoices],
    enabled: read, gcTime: 0, retry: false,
    queryFn: ({ signal }) => apiClients.finance.get<Estimate>(
      '/service-estimates/by-ticket/' + encodeURIComponent(ticketId), { signal }),
  });
  if (!read) return null;
  const estimate = query.data;
  return <section aria-label="Service estimate" className="my-4 space-y-2 rounded-lg border bg-surface p-4 text-sm">
    <h3 className="font-semibold">Service estimate</h3>
    {query.isError ? <p role="alert">Estimate unavailable or restricted. <button className="underline"
      onClick={() => void query.refetch()}>Retry</button></p> : !estimate ? <p>Checking service charges…</p> :
      !estimate.linked ? create ?
        <Link className="text-primary underline" href={'/quotes/new?serviceTicketId=' + encodeURIComponent(ticketId)}>
          Prepare a service quote
        </Link> : <p>No estimate linked.</p> : <>
        <p><Link className="underline" href={'/quotes/' + estimate.quote.id}>{estimate.quote.quoteNumber}</Link>
          {' · '}{estimate.quote.status} · {estimate.quote.total} {estimate.quote.currency}</p>
        {estimate.order && <p><Link className="underline" href={'/orders/' + estimate.order.id}>
          {estimate.order.orderNumber}</Link> · {estimate.order.status} · {estimate.approvedAt ? 'Billing released' : 'Release required'}</p>}
        {invoices && estimate.invoice && <>
          <Link className="underline" href={'/invoices/' + estimate.invoice.id}>{estimate.invoice.invoiceNumber}</Link>
          {' · '}{estimate.invoice.status}
          <p>Invoiced {estimate.invoice.total} · Paid {estimate.invoice.paidAmount ?? '0'} · Credited {estimate.invoice.creditedAmount} {estimate.quote.currency}</p>
        </>}
        <p className="text-on-surface-variant">Payments and credits are separate from recognized service revenue.</p>
      </>}
  </section>;
}
