'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { useContacts } from '@/hooks/use-contacts';
import { api } from '@/lib/api-client';

interface Stakeholder {
  id: string;
  contact: { firstName: string; lastName: string; email: string | null };
  role: string;
  influence: number;
  sentiment: string;
  reportsToId: string | null;
  notes: string | null;
}

function ContactChoice() {
  const [search, setSearch] = useState('');
  const contacts = useContacts({ search });
  return <>
    <input aria-label="Search contacts" placeholder="Search contacts" className="rounded border p-2"
      value={search} onChange={(e) => setSearch(e.target.value)} />
    {contacts.isError && <p role="alert">Unable to load contacts.</p>}
    <select key={search} name="contactId" aria-label="Contact" required defaultValue="" className="rounded border p-2">
      <option value="">Choose a contact</option>
      {contacts.data?.data.map((c) => <option key={c.id} value={c.id}>
        {c.firstName} {c.lastName} {c.email}
      </option>)}
    </select>
  </>;
}

export function StakeholdersTab({ dealId, canUpdate }: { dealId: string; canUpdate: boolean }) {
  const cache = useQueryClient();
  const queryKey = ['deals', dealId, 'stakeholders'];
  const path = (process.env.NODE_ENV === 'development' ? '/crm' : '') + `/deals/${dealId}/stakeholders`;
  const query = useQuery({ queryKey, queryFn: () => api.get<Stakeholder[]>(path) });
  const [editing, setEditing] = useState<Stakeholder | 'new' | null>(null);
  const selected = editing === 'new' ? null : editing;
  const save = useMutation({
    mutationFn: async ({ remove, form }: { remove?: string; form?: FormData }) => {
      if (remove) return api.delete(path + '/' + remove);
      if (!form) throw new Error('Missing stakeholder');
      const fields = {
        role: form.get('role'), sentiment: form.get('sentiment'), notes: form.get('notes'),
        influence: Number(form.get('influence')), reportsToId: form.get('reportsToId') || null,
      };
      return selected ? api.patch(path + '/' + selected.id, fields)
        : api.post(path, { ...fields, contactId: form.get('contactId') });
    },
    onSuccess: async () => {
      setEditing(null);
      await cache.invalidateQueries({ queryKey });
    },
  });
  if (query.isPending) return <Skeleton className="h-32" />;
  if (query.isError) return <button onClick={() => query.refetch()}>Unable to load stakeholders. Retry</button>;
  const items = query.data;
  const name = (s: Stakeholder) => s.contact.firstName + ' ' + s.contact.lastName;
  return (
    <div className="space-y-3">
      {canUpdate && !editing && <Button disabled={save.isPending} onClick={() => {
        save.reset(); setEditing('new');
      }}>Add stakeholder</Button>}
      {canUpdate && editing && (
        <form className="grid gap-3 rounded border p-4" onSubmit={(event) => {
          event.preventDefault();
          save.mutate({ form: new FormData(event.currentTarget) });
        }}>
          {selected ? <h3>Edit {name(selected)}</h3> : <ContactChoice />}
          <label>Role <select name="role" defaultValue={selected?.role}>
            {['Champion', 'EconomicBuyer', 'Blocker', 'Influencer', 'User', 'TechnicalBuyer', 'Coach']
              .map((role) => <option key={role}>{role}</option>)}
          </select></label>
          <label>Influence (0–100) <input type="number" required name="influence" min={0} max={100}
            defaultValue={selected?.influence ?? 50} /></label>
          <label>Sentiment <select name="sentiment" defaultValue={selected?.sentiment ?? 'Neutral'}>
            {['Positive', 'Neutral', 'Negative', 'Unknown'].map((v) => <option key={v}>{v}</option>)}
          </select></label>
          <label>Reports to <select name="reportsToId" defaultValue={selected?.reportsToId ?? ''}>
            <option value="">Nobody</option>
            {items.filter((s) => s.id !== selected?.id).map((s) =>
              <option key={s.id} value={s.id}>{name(s)}</option>)}
          </select></label>
          <label>Notes <textarea name="notes" defaultValue={selected?.notes ?? ''} /></label>
          <Button type="submit" disabled={save.isPending}>Save stakeholder</Button>
          <Button type="button" variant="secondary" disabled={save.isPending}
            onClick={() => { setEditing(null); save.reset(); }}>Cancel</Button>
        </form>
      )}
      {save.isError && <p role="alert">Unable to save. Check for duplicate contacts or refresh and retry.</p>}
      {!items.length && !editing && <EmptyState icon="people" title="No stakeholders" description="Track decision makers here." />}
      {items.map((s) => (
        <div key={s.id} className="space-y-2 rounded-lg border border-outline-variant bg-surface p-4">
          <p className="font-medium">{name(s)} · {s.contact.email}</p>
          <p>{s.role} · Influence {s.influence} · {s.sentiment}</p>
          {s.notes && <p>{s.notes}</p>}
          {canUpdate && !editing && <div className="flex gap-3">
            <Button disabled={save.isPending} onClick={() => { save.reset(); setEditing(s); }}>Edit</Button>
            <Button disabled={save.isPending} variant="secondary" onClick={() => {
              if (window.confirm('Remove ' + name(s) + ' from this deal?')) save.mutate({ remove: s.id });
            }}>Delete</Button>
          </div>}
        </div>
      ))}
    </div>
  );
}
