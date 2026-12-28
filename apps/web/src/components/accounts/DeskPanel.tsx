'use client';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

type Summary = {
  connected: boolean;
  create: boolean;
  referrals: boolean;
  total: number;
  asOf: string;
  cases: { id: string; number: string | number; priority: string; status: string; updatedAt: string }[];
};
type Referral = { id: string; reason: string };
const field = 'rounded-md border border-outline-variant bg-surface p-2';
const action = 'rounded-md bg-primary px-3 py-2 text-on-primary disabled:opacity-50';

export function DeskPanel({
  accountId,
  deals,
}: {
  accountId: string;
  deals: { id: string; name: string; ownerId?: string | null }[];
}) {
  const actor = useAuthStore((s) => s.userId);
  const tenant = useAuthStore((s) => s.tenantId);
  const create = useAuthStore((s) => s.hasPermission('tickets:create'));
  const review = useAuthStore((s) => s.hasPermission('deals:update'));
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const key = ['desk', tenant, actor, accountId];
  const url = '/accounts/' + encodeURIComponent(accountId) + '/desk';
  const options = { retry: false, gcTime: 0, refetchInterval: 30000 } as const;
  const summary = useQuery({
    ...options,
    queryKey: [...key, page],
    queryFn: ({ signal }) => api.get<Summary>(url + '?page=' + page, { signal }),
  });
  const queue = useQuery({
    ...options,
    queryKey: [...key, 'referrals'],
    enabled: review && !!summary.data?.referrals && summary.isSuccess,
    queryFn: ({ signal }) => api.get<Referral[]>(url + '/referrals', { signal }),
  });
  const data = summary.data;
  async function submit(form: HTMLFormElement) {
    setBusy(true);
    const storageKey = JSON.stringify(key);
    try {
      const intentId = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, intentId);
      const result = await api.post<{ case: { number: string | number } }>(url, {
        ...Object.fromEntries(new FormData(form)),
        intentId,
      });
      sessionStorage.removeItem(storageKey);
      form.reset();
      setNotice('Desk case ' + result.case.number + ' confirmed.');
      setPage(1);
      await summary.refetch();
    } catch {
      setNotice(
        'Case not confirmed. Retry the same details in this tab. Check with support before submitting another case.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function decide(id: string, dealId: string) {
    setBusy(true);
    try {
      await api.patch(
        url + '/referrals/' + encodeURIComponent(id),
        dealId ? { status: 'ACCEPTED', dealId } : { status: 'DECLINED' },
      );
      setNotice(dealId ? 'Referral linked to your deal.' : 'Referral declined.');
      await queue.refetch();
    } catch {
      setNotice('Decision not confirmed. Refresh and check ownership before retrying.');
    } finally {
      setBusy(false);
    }
  }
  if (summary.isError)
    return (
      <p role="status">
        Desk history unavailable or restricted. <button onClick={() => void summary.refetch()}>Retry</button>
      </p>
    );
  if (!data?.connected) return null;
  return (
    <section aria-label="Nexus Desk" className="mb-6 space-y-3 border-b border-outline-variant pb-5 text-sm">
      <h2 className="font-bold">Nexus Desk · {data.total} {data.total === 1 ? 'case' : 'cases'}</h2>
      <p>
        Checked {new Date(data.asOf).toLocaleTimeString()} ·{' '}
        <button className="underline" onClick={() => void summary.refetch()}>
          Refresh
        </button>
      </p>
      {data.cases.map((c) => (
        <div key={c.id} className="flex flex-wrap justify-between gap-3 border-b border-outline-variant py-2">
          <strong>#{c.number}</strong>
          <span>{c.status}</span>
          <span>{c.priority}</span>
          <span>{new Date(c.updatedAt).toLocaleDateString()}</span>
        </div>
      ))}
      {data.total === 0 && <p>No Desk cases for this linked requester.</p>}
      <div className="flex gap-4">
        {page > 1 && <button onClick={() => setPage(page - 1)}>Previous</button>}
        {page * 10 < data.total && <button onClick={() => setPage(page + 1)}>Next</button>}
      </div>
      {create && data.create && (
        <details>
          <summary className="cursor-pointer font-semibold">Open a case in Desk</summary>
          <form
            className="mt-3 grid max-w-xl gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void submit(e.currentTarget);
            }}
          >
            <label className="grid">
              Subject
              <input className={field} name="subject" minLength={3} maxLength={150} required />
            </label>
            <label className="grid">
              Details shared with Desk
              <textarea className={field} name="description" maxLength={3000} required />
            </label>
            <label className="grid">
              Priority
              <select className={field} name="priority" defaultValue="MEDIUM">
                <option value="LOW">Low</option>
                <option value="MEDIUM">Medium</option>
                <option value="HIGH">High</option>
              </select>
            </label>
            <button className={action} disabled={busy}>
              Submit to Desk
            </button>
          </form>
        </details>
      )}
      {review &&
        data.referrals &&
        (queue.isError ? (
          <p>Referrals unavailable.</p>
        ) : (
          queue.data?.map((r) => (
            <form
              key={r.id}
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void decide(r.id, String(new FormData(e.currentTarget).get('dealId')));
              }}
            >
              <p className="w-full">Desk referral · {r.reason}</p>
              <select className={field} aria-label="Your deal" name="dealId" required defaultValue="">
                <option disabled value="">
                  Select your deal
                </option>
                {deals
                  .filter((d) => d.ownerId === actor)
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
              </select>
              <button className={action} disabled={busy}>
                Accept and link
              </button>
              <button type="button" disabled={busy} onClick={() => void decide(r.id, '')}>
                Decline
              </button>
            </form>
          ))
        ))}
      <p role="status">{notice}</p>
      <h2 className="font-bold">CRM tickets</h2>
    </section>
  );
}
