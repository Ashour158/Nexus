'use client';

import { useUsers } from '@/hooks/use-users';
import { memberLabel } from '@/lib/member-label';

export type Mention = { id: string; label: string };

export function mentionedIds(text: string, mentions: Mention[]) {
  return mentions.filter(m => text.includes(m.label)).map(m => m.id);
}

export function MentionPicker({ text, mentions, onChange }: {
  text: string;
  mentions: Mention[];
  onChange: (value: string, mentions: Mention[]) => void;
}) {
  const match = /(?:^|\s)@([^@\n]{0,60})$/.exec(text);
  if (!match || mentions.some(m => match[0].trimStart().startsWith(m.label + ' '))) return null;
  return <Suggestions search={match[1].trim()} onSelect={mention => {
    const value = text.slice(0, text.lastIndexOf('@')) + mention.label + ' ';
    onChange(value, [...mentions.filter(m => m.id !== mention.id && value.includes(m.label)), mention]);
  }} />;
}

function Suggestions({search, onSelect}: {search: string; onSelect: (mention: Mention) => void}) {
  const users = useUsers({ search: search.split(/\s+/)[0], limit: 100, isActive: true });
  const rows = (users.data?.data ?? []).filter(u => u.isActive &&
    [u.firstName, u.lastName].join(' ').toLocaleLowerCase().includes(search.toLocaleLowerCase())).slice(0, 10);
  return <div className="max-h-44 overflow-auto rounded border bg-surface p-1" aria-label="Mention a teammate">
    {users.isError ? 'Directory unavailable' : users.isLoading ? 'Searching…' : !rows.length && 'No matching teammates'}
    {rows.map(u =>
      <button key={u.id} type="button" className="block w-full px-2 py-1 text-start text-sm hover:bg-surface-container-high"
        onClick={() => onSelect({id: u.id, label: '@' + [u.firstName, u.lastName].filter(Boolean).join(' ')})}>
        {memberLabel(u)}
      </button>)}
  </div>;
}
