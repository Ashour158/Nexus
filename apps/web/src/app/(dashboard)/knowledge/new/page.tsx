'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useRouter } from 'next/navigation';
import { knowledgeKeys } from '@/hooks/use-knowledge';
import { useAuthStore } from '@/stores/auth.store';

async function encode(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let content = '';
  for (const byte of bytes) content += String.fromCharCode(byte);
  return { name: file.name, content: btoa(content) };
}

interface Category { id: string; name: string }

export default function NewKnowledgePage() {
  const qc = useQueryClient();
  const router = useRouter();
  const canManage = useAuthStore(s => s.hasPermission('knowledge:manage'));
  const [files, setFiles] = useState<File[]>([]);
  const categories = useQuery({ queryKey: ['knowledge-categories'], queryFn: () => apiClients.knowledge.get<Category[]>('/knowledge/categories') });
  const [title, setTitle] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [tags, setTags] = useState('');
  const [body, setBody] = useState('## Draft article');

  const save = useMutation({
    mutationFn: async (status: 'DRAFT' | 'PUBLISHED') => {
      if (files.length > 4 || files.reduce((total, file) => total + file.size, 0) > 393216) {
        throw new Error('Attach up to four files, 384 KB total.');
      }
      return apiClients.knowledge.post<{id:string}>('/knowledge/articles', {
        title, body, categoryId: categoryId || null,
        tags: tags.split(',').map(x => x.trim()).filter(Boolean),
        status, dealStages: [], attachments: await Promise.all(files.map(encode)),
      });
    },
    onSuccess: async article => {
      await qc.invalidateQueries({ queryKey: knowledgeKeys.lists() });
      router.replace('/knowledge/' + article.id);
    },
  });

  if (!canManage) return <p className="p-4">Knowledge management permission required.</p>;
  return (
    <main className="max-w-4xl space-y-4 p-4">
      <h1 className="text-2xl font-semibold text-on-surface">New knowledge article</h1>
      <section className="space-y-3 rounded-xl border border-outline-variant bg-surface p-4">
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" className="w-full rounded border border-outline-variant px-3 py-2 text-sm" />
        <div className="grid gap-2 md:grid-cols-2"><select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="rounded border border-outline-variant px-3 py-2 text-sm"><option value="">Select category</option>{(categories.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select><input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Tags: comma separated" className="rounded border border-outline-variant px-3 py-2 text-sm" /></div>
        <textarea rows={14} value={body} onChange={(e) => setBody(e.target.value)} className="w-full rounded border border-outline-variant px-3 py-2 text-sm" />
        <label className="block text-sm">Attach up to 4 files (PDF, PNG, JPEG, TXT, 384 KB total)<input type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.txt" onChange={event => setFiles(Array.from(event.target.files ?? []))} className="mt-1 block w-full text-sm" /></label>
        <div className="flex flex-wrap gap-2"><button onClick={() => save.mutate('PUBLISHED')} className="rounded bg-primary px-3 py-2 text-sm text-white" disabled={!title || save.isPending}>Publish</button><button onClick={() => save.mutate('DRAFT')} className="rounded border border-outline-variant px-3 py-2 text-sm" disabled={!title || save.isPending}>Save draft</button></div>
        {save.error && <p role="alert" className="text-sm text-error">{save.error.message}</p>}
      </section>
    </main>
  );
}
