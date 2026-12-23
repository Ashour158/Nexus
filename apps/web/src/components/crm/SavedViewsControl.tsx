'use client';
import { useAuthStore } from '@/stores/auth.store';

import { useEffect, useRef, useState } from 'react';
import { Bookmark, Check, ChevronDown, Plus, Trash2, Users } from 'lucide-react';
import { cn } from '@/lib/cn';
import {
  useCreateSavedView,
  useDeleteSavedView,
  useSavedViews,
  type SavedView,
  type SavedViewEntityType,
} from '@/hooks/use-saved-views';

/**
 * Small, unobtrusive "Views" control for list-page headers.
 *
 * - Lists saved views (GET /saved-views).
 * - Saves the page's current filter state (POST /saved-views).
 * - Applies a view by loading its filters back into page state (onApply).
 * - Deletes a view (DELETE /saved-views/:id).
 *
 * Endpoints may 404 until the backend deploys; the list degrades to empty.
 */
export function SavedViewsControl({
  entityType,
  currentFilters,
  onApply,
}: {
  entityType: SavedViewEntityType;
  currentFilters: Record<string, unknown>;
  onApply: (filters: Record<string, unknown>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [isShared, setIsShared] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const canSave = useAuthStore(s => !s.roles.includes('READ_ONLY'));
  const userId = useAuthStore(s => s.userId);
  const viewsQuery = useSavedViews(entityType);
  const createView = useCreateSavedView();
  const deleteView = useDeleteSavedView();
  const views = viewsQuery.data ?? [];

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setSaving(false);
      }
    };
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); setSaving(false); }
    };
    document.addEventListener('keydown', dismiss);
    document.addEventListener('mousedown', handler);
    return () => {
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('mousedown', handler);
    };
  }, [open]);

  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    createView.mutate(
      { entityType, name: trimmed, filters: currentFilters, isShared },
      {
        onSuccess: () => {
          setName('');
          setIsShared(false);
          setSaving(false);
        },
      }
    );
  };

  return (
    <div ref={wrapRef} className="relative flex max-w-full flex-wrap items-center gap-2">
      {viewsQuery.isError && <button type="button" className="text-sm text-error" onClick={() => void viewsQuery.refetch()}>Retry loading views</button>}
      {(createView.isError || deleteView.isError) && <span role="alert" className="text-sm text-error">View change failed. Try again.</span>}
      {views.slice(0, 3).map((view) => (
        <button key={view.id} type="button" title={view.name}
          className="hidden max-w-32 truncate border-b-2 border-transparent px-1 py-2 text-sm font-medium text-primary hover:border-primary xl:block"
          onClick={() => { onApply(view.filters ?? {}); setOpen(false); }}>
          {view.name}
        </button>
      ))}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 items-center gap-2 rounded-md border border-outline-variant px-3 text-xs font-bold text-on-surface-variant hover:bg-surface-container-low"
      >
        <Bookmark className="h-3.5 w-3.5" />
        Views
        {views.length > 0 ? (
          <span className="rounded-full bg-surface-container-high px-1.5 text-[10px] text-on-surface-variant">
            {views.length}
          </span>
        ) : null}
        <ChevronDown className="h-3.5 w-3.5" />
      </button>

      {open ? (
        <div className="absolute end-0 top-full z-40 mt-2 w-72 max-md:fixed max-md:inset-x-3 max-md:top-14 max-md:w-auto overflow-hidden rounded-lg border border-outline-variant bg-surface shadow-lg">
          <div className="max-h-64 overflow-y-auto p-1">
            {viewsQuery.isLoading ? (
              <p className="px-3 py-4 text-center text-xs text-on-surface-variant">Loading views…</p>
            ) : views.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-on-surface-variant">
                No saved views yet.
              </p>
            ) : (
              views.map((view) => (
                <ViewRow
                  key={view.id}
                  view={view}
                  onApply={() => {
                    onApply(view.filters ?? {});
                    setOpen(false);
                  }}
                  onDelete={canSave && view.ownerId === userId ? () => deleteView.mutate({ id: view.id, entityType }) : undefined}
                  deleting={deleteView.isPending}
                />
              ))
            )}
          </div>

          {canSave && <div className="border-t border-outline-variant p-2">
            {saving ? (
              <div className="space-y-2">
                <input
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSave();
                    if (e.key === 'Escape') setSaving(false);
                  }}
                  placeholder="View name…"
                  className="h-9 w-full rounded-md border border-outline-variant px-2.5 text-sm outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/30"
                />
                <label className="flex items-center gap-2 px-0.5 text-xs text-on-surface-variant">
                  <input
                    type="checkbox"
                    checked={isShared}
                    onChange={(e) => setIsShared(e.target.checked)}
                    className="rounded border-outline-variant"
                  />
                  <Users className="h-3.5 w-3.5" />
                  Share with team
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={!name.trim() || createView.isPending}
                    className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md bg-primary text-xs font-bold text-white hover:bg-primary disabled:opacity-60"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {createView.isPending ? 'Saving…' : 'Save'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSaving(false)}
                    className="inline-flex h-9 items-center justify-center rounded-md border border-outline-variant px-3 text-xs font-bold text-on-surface-variant hover:bg-surface-container-low"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setSaving(true)}
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-outline-variant text-xs font-bold text-on-surface hover:bg-surface-container-low"
              >
                <Plus className="h-3.5 w-3.5" />
                Save current view
              </button>
            )}
          </div>}
        </div>
      ) : null}
    </div>
  );
}

function ViewRow({
  view,
  onApply,
  onDelete,
  deleting,
}: {
  view: SavedView;
  onApply: () => void;
  onDelete?: () => void;
  deleting: boolean;
}) {
  return (
    <div className="group flex items-center gap-1 rounded-md px-1 hover:bg-surface-container-low">
      <button
        type="button"
        onClick={onApply}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left text-sm text-on-surface"
      >
        <Bookmark className="h-3.5 w-3.5 shrink-0 text-on-surface-variant" />
        <span className="truncate">{view.name}</span>
        {view.isShared ? (
          <Users className="h-3 w-3 shrink-0 text-on-surface-variant" aria-label="Shared" />
        ) : null}
      </button>
      {onDelete && <button
        type="button"
        onClick={onDelete}
        disabled={deleting}
        aria-label={`Delete view ${view.name}`}
        className={cn(
          'shrink-0 rounded p-1.5 text-on-surface-variant opacity-0 transition hover:bg-error-container hover:text-error group-hover:opacity-100',
          deleting && 'opacity-100'
        )}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>}
    </div>
  );
}
