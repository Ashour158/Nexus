'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';

type Policy = { winDeal: boolean; createOrder: boolean; draftInvoice: boolean };
const path = '/quotes/config/acceptance';
const options = [
  ['winDeal', 'Mark the linked deal Won when a quote is accepted'],
  ['createOrder', 'Create a confirmed sales order from an accepted quote'],
  ['draftInvoice', 'Prepare a draft invoice when an order is confirmed'],
] as const;

export function CommercialMilestones() {
  const tenant = useAuthStore(s => s.tenantId);
  const canEdit = useAuthStore(s => s.hasPermission('settings:update'));
  const client = useQueryClient();
  const queryKey = ['commercial-milestones', tenant];
  const query = useQuery({
    queryKey, enabled: !!tenant && canEdit,
    queryFn: () => apiClients.finance.get<Policy>(path),
  });
  const save = useMutation({
    mutationFn: (value: Policy) => apiClients.finance.put<Policy>(path, value),
    onSuccess: data => client.setQueryData(queryKey, data),
  });
  if (!canEdit) return null;
  return <section className="space-y-3 rounded-xl border border-outline-variant bg-surface p-5">
    <h2 className="font-semibold">Commercial milestones</h2>
    <p className="text-sm text-on-surface-variant">
      Applies to future transactions across this company. Leave automatic ordering off if a purchase order
      or countersignature is required. Scheduled billing stays separate. Drafts are never sent automatically.
    </p>
    {query.isError && <p role="alert">Could not load milestones. <button onClick={() => void query.refetch()}>Retry</button></p>}
    {query.data && <form key={tenant} className="space-y-3" onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      save.mutate({ winDeal: form.has('winDeal'), createOrder: form.has('createOrder'), draftInvoice: form.has('draftInvoice') });
    }} onChange={() => save.reset()}>
      <fieldset disabled={save.isPending} className="space-y-2">
        {options.map(([name, label]) => <label className="flex items-center gap-2 text-sm" key={name}>
          <input type="checkbox" name={name} defaultChecked={query.data[name]} />{label}
        </label>)}
        <Button variant="secondary" type="submit" isLoading={save.isPending}>Save milestones</Button>
      </fieldset>
    </form>}
    {save.isError && <p role="alert">Milestones were not saved. Check your access and retry.</p>}
    {save.isSuccess && <p role="status">Commercial milestones saved.</p>}
  </section>;
}
