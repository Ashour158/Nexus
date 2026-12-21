import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';

export function CadenceReceipts({ id }: { id: string }) {
  const stats = useQuery({
    queryKey: ['cadences', 'analytics', id],
    queryFn: () => apiClients.cadence.get<{ email: Record<string, number> }>('/cadences/' + id + '/analytics'),
    retry: false,
  });
  const email = stats.data?.email;
  if (!email || stats.isError) return <div className="lg:col-span-12 text-sm">
    {stats.isLoading ? 'Loading delivery records…' : 'Email outcomes unavailable. No totals are shown.'}
    {!stats.isLoading && <button className="ml-2 text-primary underline" onClick={() => void stats.refetch()}>Retry</button>}
  </div>;
  const confirmed = email.accepted! + email.delivered! + email.bounced!;
  return <section aria-label="Email outcomes" className="lg:col-span-12 rounded-xl border border-outline-variant p-4">
    <h2 className="font-semibold">Email outcomes</h2>
    <dl className="my-2 flex flex-wrap gap-x-5 gap-y-2">
      {Object.entries(email).map(([label, value]) => <div key={label}>
        <dt className="text-xs capitalize text-on-surface-variant">{label === 'reported' ? 'Rep reported' : label}</dt>
        <dd className="font-semibold tabular-nums">{value}</dd></div>)}
    </dl>
    <p className="text-xs">Latest outcome per email step. Delivery confirmed for {email.delivered} of {confirmed} transport-accepted messages, including later bounces in the denominator. Manual logs are excluded.</p>
  </section>;
}
