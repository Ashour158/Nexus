'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useKnowledgeArticles, type KnowledgeArticle } from '@/hooks/use-knowledge';
import { useAuthStore } from '@/stores/auth.store';
import { ExportButton } from '@/components/export/ExportButton';
import { BookOpen, Search } from 'lucide-react';
import {
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMStatusBadge,
  CRMToolbar,
} from '@/components/ui/crm';

export default function KnowledgePage() {
  const [query, setQuery] = useState('');
  const [search, fetchArticles] = useState('');
  const [status, setStatus] = useState<KnowledgeArticle['status']>('PUBLISHED');
  const canManage = useAuthStore(s => s.hasPermission('knowledge:manage'));
  const { data: articles = [], isLoading: loading, isError } = useKnowledgeArticles({
    status: canManage ? status : 'PUBLISHED', search,
  });

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    fetchArticles(query);
  };

  return (
    <CRMModuleShell className="max-w-3xl">
      <CRMPageHeader
        icon={BookOpen}
        title="Knowledge Base"
        description="Sales playbooks, battle cards, and product docs"
        actions={<div className="flex items-center gap-2">
          {canManage && <Link href="/knowledge/new" className="rounded-lg bg-primary px-3 py-2 text-sm text-on-primary">New article</Link>}
          <ExportButton module="knowledge" />
        </div>}
      />
      <CRMToolbar>
      <form onSubmit={handleSearch} className="flex w-full gap-2">
        {canManage && <select aria-label="Publication status" value={status}
          className="rounded-lg border border-outline-variant bg-surface px-2 text-sm"
          onChange={e => setStatus(e.target.value as KnowledgeArticle['status'])}>
          <option value="PUBLISHED">Published</option>
          <option value="DRAFT">Drafts</option>
          <option value="ARCHIVED">Archived</option>
        </select>}
        <input className="flex-1 rounded-lg border border-outline-variant px-3 py-2 text-sm" placeholder="Search articles..." value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="submit" className="rounded-lg bg-primary px-4 py-2 text-sm text-on-primary">Search</button>
      </form>
      </CRMToolbar>
      {isError ? <p role="alert">Could not load articles.</p> : loading ? (
        <div className="space-y-3">{[1, 2, 3].map((i) => <div key={i} className="h-20 animate-pulse rounded-xl bg-surface-container-high" />)}</div>
      ) : articles.length === 0 ? (
        <CRMEmptyState
          icon={Search}
          title="No articles found"
          description={`No results for "${query}". Try different keywords`}
          action={(
            <button
              onClick={() => { setQuery(''); fetchArticles(''); }}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-on-primary hover:bg-primary/90"
            >
              Clear search
            </button>
          )}
        />
      ) : (
        <div className="space-y-3">
          {articles.map((a) => (
            <Link href={'/knowledge/' + a.id} key={a.id} className="block cursor-pointer rounded-xl border border-outline-variant bg-surface p-4 transition-shadow hover:shadow-sm">
              <div className="flex items-start justify-between">
                <div>
                  <CRMStatusBadge tone="blue">{a.category?.name ?? a.status}</CRMStatusBadge>
                  <h3 className="mt-2 font-medium text-on-surface">{a.title}</h3>
                  <p className="mt-1 line-clamp-2 text-sm text-on-surface-variant">{a.body.slice(0, 120)}...</p>
                </div>
              </div>
              <div className="mt-3 flex justify-between text-xs text-on-surface-variant">
                <span>{a.viewCount ?? a.views ?? 0} views</span>
                <span>{new Date(a.updatedAt).toLocaleDateString()}</span>
              </div>
            </Link>
          ))}
        </div>
      )}
    </CRMModuleShell>
  );
}
