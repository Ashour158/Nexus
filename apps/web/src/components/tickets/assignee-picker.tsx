'use client';

import { useEffect, useState } from 'react';
import { useUsers, type UserRef } from '@/hooks/use-users';

// A stable display code distinguishes peers across pages and searches. It is
// not a credential or an identifier accepted by any write endpoint.
function memberCode(value: string): string {
  let code = 2166136261;
  for (const c of value) code = Math.imul(code ^ c.charCodeAt(0), 16777619);
  return (code >>> 0).toString(36).toUpperCase().padStart(7, '0');
}

export function memberLabel(member: UserRef): string {
  const name = [member.firstName, member.lastName].filter(Boolean).join(' ').trim() || 'Team member';
  return [name, member.directoryLabel, member.email || memberCode(member.id)].filter(Boolean).join(' \u00b7 ');
}

interface Props {
  id: string;
  value: string;
  disabled?: boolean;
  current?: UserRef;
  onChange: (id: string) => void;
}

export function AssigneePicker({ id, value, current, disabled, onChange }: Props) {
  const [input, setInput] = useState('');
  const [{ search, page }, setFilters] = useState({ search: '', page: 1 });
  const [selected, setSelected] = useState<UserRef>();
  useEffect(() => {
    if (input.trim() === search) return;
    const timer = setTimeout(() => setFilters({ search: input.trim(), page: 1 }), 250);
    return () => clearTimeout(timer);
  }, [input, search]);
  const query = useUsers({ forTicket: true, search, page, limit: 50 });
  const rows = query.data?.data ?? [];
  const pages = query.data?.totalPages ?? 0;
  const selectedRow = selected?.id === value ? selected : current;
  const busy = query.isLoading || input.trim() !== search;
  return (
    <div className="grid min-w-0 gap-1">
      {(input || pages > 1 || page > 1) && (
        <input type="search" aria-label="Search ticket assignees" placeholder="Search by first or last name"
          className="w-full rounded border border-outline-variant bg-transparent p-2 text-sm"
          value={input} onChange={e => setInput(e.target.value)} />
      )}
      <select id={id} className="h-9 w-full min-w-0 max-w-full rounded-lg border border-outline-variant bg-transparent px-2 text-sm"
        disabled={disabled || busy || query.isError} value={value} onChange={e => {
          const next = e.target.value;
          setSelected(rows.find(row => row.id === next));
          onChange(next);
        }}>
        <option value="">Unassigned</option>
        {value && !rows.some(row => row.id === value) && (
          <option value={value} disabled>{selectedRow?.id === value ? memberLabel(selectedRow) : 'Current assignee'}</option>
        )}
        {rows.map(row => <option key={row.id} value={row.id}>{memberLabel(row)}</option>)}
      </select>
      {query.isError
        ? <button type="button" onClick={() => void query.refetch()}>Unable to load assignees. Retry</button>
        : !busy && rows.length === 0 && <span role="status">No matching support agents</span>}
      {(pages > 1 || page > 1) && (
        <div className="flex items-center gap-2 text-xs">
          <button type="button" disabled={busy || page === 1} onClick={() => setFilters({ search, page: page - 1 })}>Previous agents</button>
          <span aria-live="polite">{page} / {pages || page}</span>
          <button type="button" disabled={busy || page >= pages} onClick={() => setFilters({ search, page: page + 1 })}>Next agents</button>
        </div>
      )}
    </div>
  );
}
