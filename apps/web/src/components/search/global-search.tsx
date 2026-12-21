'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bookmark, BookmarkPlus, Building2, Clock, FileText, Plus, Search, TrendingUp, Trash2, User, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useNavLabel } from '@/components/layout/navigation-locale';
import { useAuthStore } from '@/stores/auth.store';
import {
  useCreateSavedSearch,
  useDeleteSavedSearch,
  useRecentSearches,
  useSavedSearches,
} from '@/hooks/use-saved-searches';

interface SearchResult {
  id: string;
  type: 'contact' | 'deal' | 'lead' | 'account' | 'note' | 'custom';
  title: string;
  subtitle: string;
  href: string;
}

const TYPE_CONFIG = {
  contact: { icon: User, label: 'Contact', color: 'text-primary', bg: 'bg-primary-container' },
  deal: { icon: TrendingUp, label: 'Deal', color: 'text-success', bg: 'bg-success-container' },
  lead: { icon: User, label: 'Lead', color: 'text-tertiary', bg: 'bg-tertiary-container' },
  account: { icon: Building2, label: 'Account', color: 'text-primary', bg: 'bg-primary-container' },
  custom: { icon: FileText, label: 'Custom record', color: 'text-primary', bg: 'bg-primary-container' },
  note: { icon: FileText, label: 'Note', color: 'text-on-surface-variant', bg: 'bg-surface-container-low' },
} as const;

async function searchAll(q: string, signal: AbortSignal): Promise<SearchResult[]> {
  if (!q.trim()) return [];
  const token = useAuthStore.getState().accessToken ?? '';
  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&limit=10`, {
    signal,
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('Search unavailable');
  // The `/api/search` proxy flattens the backend's keyed entity arrays into a
  // single tagged `hits` array with a canonical `type` + ready-made `href`.
  const data = (await res.json().catch(() => ({ hits: [] }))) as {
    hits?: Array<{ id: string; type?: string; title?: string; subtitle?: string; href?: string }>;
  };
  return (data.hits ?? []).map((hit) => {
    const t = hit.type ?? 'contact';
    const type: SearchResult['type'] =
      t === 'custom' ? 'custom' :
      t === 'deal' ? 'deal' :
      t === 'lead' ? 'lead' :
      t === 'account' ? 'account' :
      t === 'contact' ? 'contact' :
      'note';
    const href =
      hit.href ??
      (type === 'deal' ? `/deals/${hit.id}` :
        type === 'account' ? `/accounts/${hit.id}` :
        type === 'lead' ? `/leads/${hit.id}` :
        `/contacts/${hit.id}`);
    return {
      id: hit.id,
      type,
      title: hit.title ?? 'Untitled',
      subtitle: hit.subtitle ?? '',
      href,
    };
  });
}

export function GlobalSearch({ onOpenChange, commands = [] }: {
  onOpenChange: (value: boolean) => void;
  commands?: Array<{ name: string; run: () => void }>;
}) {
  const label = useNavLabel();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const { data: recent = [] } = useRecentSearches(10, true);
  const { data: saved = [] } = useSavedSearches();
  const createSaved = useCreateSavedSearch();
  const deleteSaved = useDeleteSavedSearch();

  const trimmed = query.trim();
  const matches = commands.filter((command) =>
    command.name.toLowerCase().includes(trimmed.toLowerCase())
  );
  const count = matches.length + results.length;
  const alreadySaved = saved.some((s) => s.query.toLowerCase() === trimmed.toLowerCase());

  function handleSaveCurrent() {
    if (!trimmed || alreadySaved || createSaved.isPending) return;
    createSaved.mutate({ name: trimmed, query: trimmed });
  }

  useEffect(() => inputRef.current?.focus(), []);

  useEffect(() => {
    setResults([]);
    setActive(0);
    setFailed(false);
    setLoading(Boolean(trimmed));
    if (!trimmed) return;
    const controller = new AbortController();
    const { signal } = controller;
    const delay = setTimeout(async () => {
      try {
        const hits = await searchAll(trimmed, signal);
        if (!signal.aborted) setResults(hits);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }, 200);
    return () => {
      clearTimeout(delay);
      controller.abort();
    };
  }, [trimmed]);

  useEffect(() => {
    document.getElementById('nexus-result-' + active)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!count) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const change = event.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + change + count) % count);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const command = matches[active];
      const result = results[active - matches.length];
      if (command) command.run();
      else if (result) {
        onOpenChange(false);
        router.push(result.href);
      }
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="rail-search-dialog">
        <DialogTitle className="sr-only">{label('Search Nexus')}</DialogTitle>
        <DialogDescription className="sr-only">{label('Search contacts, deals, companies, leads...')}</DialogDescription>
        <div className="flex items-center gap-2 border-b border-outline-variant ps-4 pe-14">
          <Search className="h-4 w-4 flex-shrink-0 text-on-surface-variant" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            aria-label={label('Search Nexus')}
            aria-controls={count ? 'nexus-results' : undefined}
            aria-activedescendant={active < count ? 'nexus-result-' + active : undefined}
            placeholder={label('Search contacts, deals, companies, leads...')}
            className="min-w-0 flex-1 bg-transparent py-4 text-base md:text-sm text-on-surface outline-none placeholder-on-surface-variant/60"
          />
          {trimmed ? (
            <button
              onClick={handleSaveCurrent}
              disabled={alreadySaved || createSaved.isPending}
              title={label(alreadySaved ? 'Search saved' : 'Save this search')}
              aria-label={label(alreadySaved ? 'Search saved' : 'Save this search')}
              className={`flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium transition-colors ${
                alreadySaved
                  ? 'text-primary'
                  : 'text-on-surface-variant hover:bg-primary-container hover:text-primary'
              } disabled:cursor-default`}
            >
              {alreadySaved ? <Bookmark className="h-4 w-4 fill-current" /> : <BookmarkPlus className="h-4 w-4" />}
            </button>
          ) : null}
          {query ? (
            <button onClick={() => setQuery('')} aria-label={label('Clear search')}>
              <X className="h-4 w-4 text-on-surface-variant hover:text-on-surface-variant" />
            </button>
          ) : null}
        </div>

        <div id="nexus-results" className="max-h-[55vh] overflow-y-auto">
          {matches.length > 0 && (
            <div className="py-1">
              <p className="px-4 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-on-surface-variant">
                {label('Quick actions')}
              </p>
              {matches.map((command, i) => (
                <button
                  key={command.name}
                  id={'nexus-result-' + i}
                  type="button"
                  onClick={command.run}
                  className={`flex w-full items-center gap-3 px-4 py-2 text-sm ${i === active ? 'bg-primary-container' : 'hover:bg-surface-container-low'}`}
                >
                  <Plus className="h-4 w-4 text-primary" aria-hidden />
                  {command.name}
                </button>
              ))}
            </div>
          )}
          {!trimmed ? (
            <div className="py-1">
              {recent.length > 0 ? (
                <div>
                  <p className="px-4 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-on-surface-variant">
                    {label('Recent')}
                  </p>
                  {recent.map((r) => (
                    <button
                      key={r.id}
                      onClick={() => {
                        setQuery(r.query);
                        setTimeout(() => inputRef.current?.focus(), 0);
                      }}
                      className="flex w-full items-center gap-3 px-4 py-2 text-start transition-colors hover:bg-surface-container-low"
                    >
                      <Clock className="h-3.5 w-3.5 flex-shrink-0 text-on-surface-variant" />
                      <span className="truncate text-sm text-on-surface">{r.query}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {saved.length > 0 ? (
                <div>
                  <p className="px-4 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-on-surface-variant">
                    {label('Saved')}
                  </p>
                  {saved.map((s) => (
                    <div
                      key={s.id}
                      className="group flex items-center gap-3 px-4 py-2 transition-colors hover:bg-surface-container-low"
                    >
                      <Bookmark className="h-3.5 w-3.5 flex-shrink-0 fill-current text-primary" />
                      <button
                        onClick={() => {
                          setQuery(s.query);
                          setTimeout(() => inputRef.current?.focus(), 0);
                        }}
                        className="min-w-0 flex-1 text-start"
                      >
                        <span className="block truncate text-sm text-on-surface">{s.name}</span>
                        {s.name !== s.query ? (
                          <span className="block truncate text-xs text-on-surface-variant">{s.query}</span>
                        ) : null}
                      </button>
                      <button
                        onClick={() => deleteSaved.mutate(s.id)}
                        aria-label={`${label("Delete saved search")} ${s.name}`}
                        className="flex-shrink-0 rounded p-1 text-on-surface-variant opacity-60 transition hover:bg-error-container hover:text-error group-hover:opacity-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              {recent.length === 0 && saved.length === 0 ? (
                <div className="px-4 py-6 text-center text-sm text-on-surface-variant">
                  {label('Type a name, company or deal title to begin.')}
                </div>
              ) : null}
            </div>
          ) : null}

          {loading ? <div className="px-4 py-6 text-center text-sm text-on-surface-variant">{label('Searching...')}</div> : null}
          {failed && <div role="alert" className="p-5 text-error">{label('Search unavailable. Try again.')}</div>}
          {!failed && !loading && !count && query.trim() ? (
            <div className="px-4 py-6 text-center text-sm text-on-surface-variant">{label('No results for')} &quot;{query}&quot;</div>
          ) : null}

          {!loading && results.length > 0 ? (
            <div className="py-1">
              {results.map((r, index) => {
                const i = index + matches.length;
                const cfg = TYPE_CONFIG[r.type];
                const Icon = cfg.icon;
                return (
                  <Link
                    key={r.type + r.id}
                    id={'nexus-result-' + i}
                    href={r.href}
                    onClick={() => {
                      onOpenChange(false);
                      setQuery('');
                    }}
                    className={`flex items-center gap-3 px-4 py-2.5 transition-colors ${i === active ? 'bg-primary-container' : 'hover:bg-surface-container-low'}`}
                  >
                    <span className={`flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md ${cfg.bg}`}>
                      <Icon className={`h-3.5 w-3.5 ${cfg.color}`} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-on-surface">{r.title}</p>
                      <p className="truncate text-xs text-on-surface-variant">{r.subtitle}</p>
                    </div>
                    <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${cfg.bg} ${cfg.color}`}>{label(cfg.label)}</span>
                  </Link>
                );
              })}
            </div>
          ) : null}
        </div>
        <div className="hidden items-center gap-3 border-t border-outline-variant bg-surface-container-low px-4 py-2 text-[11px] text-on-surface-variant sm:flex">
          <span>&#8593;&#8595; {label('navigate')}</span>
          <span>&#8629; {label('select')}</span>
          <span>Esc {label('Close')}</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
