'use client';

import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useState } from 'react';
import { useConfirm } from '@/hooks/use-confirm';
import { Copy, Pencil, Trash2, Archive, CheckCircle } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '@/components/ui/button';
import { TableSkeleton } from '@/components/ui/skeleton';
import {
  useKnowledgeArticle,
  useUpdateKnowledgeArticle,
  usePublishKnowledgeArticle,
  useArchiveKnowledgeArticle,
  useDeleteKnowledgeArticle,
} from '@/hooks/use-knowledge';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

export default function KnowledgeArticlePage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params?.id ?? '';
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canRead = hasPermission('knowledge:read');
  const canManage = hasPermission('knowledge:manage');
  const { confirm, ConfirmDialog } = useConfirm();
  const articleQuery = useKnowledgeArticle(id);
  const updateArticle = useUpdateKnowledgeArticle();
  const publishArticle = usePublishKnowledgeArticle();
  const archiveArticle = useArchiveKnowledgeArticle();
  const deleteArticle = useDeleteKnowledgeArticle();

  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState({ title: '', body: '' });

  const article = articleQuery.data;

  if (!canRead) {
    return (
      <main className="p-6">
        <div className="rounded-xl border border-warning/30 bg-warning-container p-4 text-sm text-on-warning-container">
          You do not have permission to view knowledge base articles.
        </div>
      </main>
    );
  }

  if (articleQuery.isLoading) {
    return (
      <main className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <article className="space-y-4 rounded-xl border border-outline-variant bg-surface p-4 lg:col-span-8">
          <TableSkeleton rows={6} cols={1} />
        </article>
      </main>
    );
  }

  if (!article) {
    return (
      <main className="p-6">
        <div className="rounded-xl border border-error/30 bg-error-container p-4 text-sm text-error">
          Article not found.
        </div>
        <Link href="/knowledge" className="mt-2 inline-block text-sm underline">
          Back to knowledge base
        </Link>
      </main>
    );
  }

  const art = article;

  function startEdit() {
    setEditForm({ title: art!.title, body: art!.body });
    setEditing(true);
  }

  function saveEdit() {
    updateArticle.mutate(
      { id, data: { title: editForm.title, body: editForm.body } },
      {
        onSuccess: () => {
          setEditing(false);
          notify.success('Article updated');
        },
        onError: (err) => notify.error('Update failed', err.message),
      }
    );
  }

  return (
    <main className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <article className="space-y-4 rounded-xl border border-outline-variant bg-surface p-4 lg:col-span-8">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-sm text-on-surface-variant">
              <Link href="/knowledge" className="hover:text-on-surface">
                Knowledge Base
              </Link>
              <span> / </span>
              <span className="text-xs">{art.status}</span>
            </div>
            {editing ? (
              <input
                value={editForm.title}
                onChange={(e) => setEditForm((f) => ({ ...f, title: e.target.value }))}
                className="mt-1 w-full rounded border border-outline-variant px-3 py-2 text-xl font-bold text-on-surface"
              />
            ) : (
              <h1 className="mt-1 text-2xl font-semibold text-on-surface">{art.title}</h1>
            )}
            <p className="text-sm text-on-surface-variant">
              Author: {article.authorId ?? 'N/A'} · Last updated:{' '}
              {article.updatedAt ? new Date(article.updatedAt).toLocaleDateString() : '—'}
            </p>
          </div>
          {canManage && <div className="flex flex-wrap gap-2">
            {editing ? (
              <>
                <Button type="button" onClick={saveEdit} disabled={updateArticle.isPending}>
                  {updateArticle.isPending ? 'Saving…' : 'Save'}
                </Button>
                <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="secondary" onClick={startEdit}>
                  <Pencil className="h-4 w-4" /> Edit
                </Button>
                {art.status === 'DRAFT' && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() =>
                      publishArticle.mutate(id, {
                        onSuccess: () => notify.success('Article published'),
                        onError: (err) => notify.error('Publish failed', err.message),
                      })
                    }
                    disabled={publishArticle.isPending}
                  >
                    <CheckCircle className="h-4 w-4" /> Publish
                  </Button>
                )}
                {art.status === 'PUBLISHED' && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() =>
                      archiveArticle.mutate(id, {
                        onSuccess: () => notify.success('Article archived'),
                        onError: (err) => notify.error('Archive failed', err.message),
                      })
                    }
                    disabled={archiveArticle.isPending}
                  >
                    <Archive className="h-4 w-4" /> Archive
                  </Button>
                )}
                <Button
                  type="button"
                  variant="destructive"
                  onClick={async () => {
                    if (await confirm('Delete this article?', 'Delete Article')) {
                      deleteArticle.mutate(id, {
                        onSuccess: () => {
                          notify.success('Article deleted');
                          router.push('/knowledge');
                        },
                        onError: (err) => notify.error('Delete failed', err.message),
                      });
                    }
                  }}
                  disabled={deleteArticle.isPending}
                >
                  <Trash2 className="h-4 w-4" /> Delete
                </Button>
              </>
            )}
          </div>}
        </div>

        {editing ? (
          <textarea
            value={editForm.body}
            onChange={(e) => setEditForm((f) => ({ ...f, body: e.target.value }))}
            rows={20}
            className="w-full rounded border border-outline-variant px-3 py-2 text-sm font-mono"
          />
        ) : (
          <div className="prose prose-gray max-w-none rounded bg-surface-container-low p-4">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{art.body ?? ''}</ReactMarkdown>
          </div>
        )}

        {art.attachments?.length ? (
          <section aria-label="Article attachments" className="space-y-2">
            <h2 className="font-medium">Attachments</h2>
            {art.attachments.map((file, i) => <a key={i} download={file.name}
              className="block text-sm text-primary underline"
              href={'data:application/octet-stream;base64,' + file.content}>{file.name}</a>)}
          </section>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => navigator.clipboard.writeText(window.location.href)}
            className="rounded border border-outline-variant px-3 py-2 text-sm hover:bg-surface-container-low"
          >
            Copy link
          </button>
          <button
            onClick={() => {
              const summary = art.body?.slice(0, 500) ?? '';
              navigator.clipboard
                .writeText(summary)
                .then(() => notify.success('Copied to clipboard'))
                .catch(() => notify.error('Could not copy'));
            }}
            className="flex items-center gap-2 rounded border border-outline-variant px-3 py-2 text-sm text-primary hover:text-primary hover:bg-surface-container-low"
          >
            <Copy className="h-4 w-4" /> Use in email
          </button>
        </div>

        {art.tags && art.tags.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {art.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-full bg-surface-container-high px-2 py-0.5 text-xs font-medium text-on-surface"
              >
                {tag}
              </span>
            ))}
          </div>
        )}
      </article>

      {ConfirmDialog}
      <aside className="space-y-4 lg:col-span-4">
        <div className="rounded-xl border border-outline-variant bg-surface p-4">
          <h2 className="text-sm font-semibold text-on-surface">Related articles</h2>
          <p className="mt-2 text-xs text-on-surface-variant">Related articles will appear here.</p>
        </div>
      </aside>
    </main>
  );
}
