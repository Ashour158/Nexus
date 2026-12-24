'use client';

import { useState } from 'react';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

export function ComplianceApproval({id, ownerId, updatedAt, valueVisible, approvedAt, closed, reviewer, evidence}:{
  id:string; ownerId?:string|null; updatedAt:string; valueVisible:boolean; approvedAt:string|null; closed?:boolean; reviewer?:string; evidence?:string;
}) {
  const canApprove = useAuthStore(s => s.userId !== ownerId && s.hasPermission('deals:win_loss') &&
    s.roles.some(role => ['SALES_MANAGER','ADMIN','SUPER_ADMIN'].includes(role)));
  const [saved, setSaved] = useState<string|null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const date = approvedAt ?? saved;
  return <section className="rounded-lg border border-outline-variant p-4 text-sm">
    <h2 className="font-semibold">Compliance and committee approval</h2>
    {date ? <p role="status">Approved on {new Date(date).toLocaleString()}{reviewer && ' by ' + reviewer}.{' '}
      {evidence?.startsWith('https://') && <a className="underline" href={evidence} target="_blank" rel="noopener noreferrer">View evidence</a>}
      {!closed && ' Changes require a new review.'}</p>
      : closed ? <p>No approval recorded for this deal.</p>
      : <p>Before marking this deal won, an independent manager must verify the evidence and approve this revision.</p>}
    {!closed && !date && canApprove && valueVisible && <form className="mt-3 grid gap-3" onSubmit={async event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      setPending(true);
      setFailed(false);
      try {
        const response = await apiClients.deals.post<{changedAt:string}>('/deals/' + id + '/compliance-approval', {
          updatedAt, evidence:fields.get('evidence'), reason:fields.get('reason'),
        });
        setSaved(response.changedAt);
      } catch {
        setFailed(true);
      } finally { setPending(false); }
    }}>
      <label>Link to verified compliance evidence
        <input name="evidence" type="url" pattern="https://.+" maxLength={1500} required className="block w-full rounded border p-2" />
      </label>
      <label>Committee decision and reason
        <textarea name="reason" required minLength={10} maxLength={1000} className="block w-full rounded border p-2" />
      </label>
      <button type="submit" disabled={pending} className="justify-self-start rounded bg-primary px-3 py-2 text-on-primary">
        {pending ? 'Saving…' : 'Approve this revision'}
      </button>
      {failed && <p role="alert">Approval was not recorded. Reload to check the deal revision and confirm you have write access.</p>}
    </form>}
  </section>;
}
