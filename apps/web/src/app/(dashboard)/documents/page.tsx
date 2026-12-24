'use client';

import { DeleteDocument } from '@/components/documents/DeleteDocument';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { File, FileText, Grid2X2, List, Sheet, Loader2 } from 'lucide-react';
import { DocumentUpload } from '@/components/documents/DocumentUpload';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { formatDate } from '@/lib/format';
import {
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

interface FileRecord {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  entityType: string;
  entityId: string;
  uploadedBy: string;
  createdAt: string;
}

function fileIcon(mime: string) {
  if (mime === 'application/pdf') return <FileText className="h-8 w-8 text-error" />;
  if (mime.includes('spreadsheet') || mime.includes('excel')) return <Sheet className="h-8 w-8 text-success" />;
  return <File className="h-8 w-8 text-primary" />;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function DocumentsPage() {
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [entityTypeFilter, setEntityTypeFilter] = useState('');

  const canRead = useAuthStore(s=>s.hasPermission('settings:read'));
  const canUpload = useAuthStore(s=>s.hasPermission('settings:update'));
  const tenant = useAuthStore(s=>s.tenantId);
  const { data, isLoading, refetch, isError } = useQuery<FileRecord[]>({
    queryKey: ['documents', 'library', tenant, entityTypeFilter],
    enabled: canRead,
    queryFn: () =>
      apiClients.storage.get<FileRecord[]>(
        `/files${entityTypeFilter ? `?entityType=${entityTypeFilter}` : ''}`
      ),
  });

  const docs = data ?? [];

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={FileText}
        title="Document Library"
        actions={
          <CRMSegmentedControl
            value={view}
            onChange={setView}
            options={[
              { value: 'grid', label: 'Grid', icon: Grid2X2 },
              { value: 'list', label: 'List', icon: List },
            ]}
          />
        }
      />

      <CRMToolbar>
        <div className="flex w-full flex-wrap gap-2 text-sm">
        <select aria-label="Filter by record type"
          value={entityTypeFilter}
          onChange={(e) => setEntityTypeFilter(e.target.value)}
          className="rounded border border-outline-variant px-2 py-1"
        >
          <option value="">All types</option>
          <option value="DEAL">Deal</option>
          <option value="CONTACT">Contact</option>
          <option value="ACCOUNT">Account</option>
          <option value="LEAD">Lead</option>
          <option value="QUOTE">Quote</option>
        </select>
        <button
          onClick={() => refetch()}
          className="ms-auto rounded border border-outline-variant px-2 py-1"
        >
          Refresh
        </button>
        </div>
      </CRMToolbar>

      {canUpload && <DocumentUpload />}

      {!canRead ? <p>Workspace file access requires administrator permission.</p> : isError ? <p role="alert">Documents could not be loaded. Refresh to retry.</p> : isLoading ? (
        <div className="flex h-40 items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-on-surface-variant" />
        </div>
      ) : docs.length === 0 ? (
        <CRMEmptyState
          icon={FileText}
          title="No documents uploaded yet."
          description="Upload a file above to get started."
        />
      ) : view === 'grid' ? (
        <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {docs.map((d) => (
            <div key={d.id}>
            <Link
              href={`/documents/${d.id}`}
              className="block rounded-xl border border-outline-variant bg-surface p-3 hover:shadow-sm transition"
            >
              <div className="h-20 rounded bg-surface-container-high grid place-items-center">
                {fileIcon(d.mimeType)}
              </div>
              <p className="mt-2 text-sm font-medium truncate">{d.filename}</p>
              <p className="text-xs text-on-surface-variant">{d.entityType}</p>
              <p className="text-xs text-on-surface-variant">{formatBytes(d.sizeBytes)} · {formatDate(d.createdAt)}</p>
            </Link>
            <DeleteDocument file={d}/>
            </div>
          ))}
        </section>
      ) : (
        <CRMTableShell>
          <table className="min-w-full text-sm">
            <thead className="bg-surface-container-low text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-3 py-2 text-start">Name</th>
                <th className="px-3 py-2 text-start">Type</th>
                <th className="px-3 py-2 text-start">Entity</th>
                <th className="px-3 py-2 text-start">Size</th>
                <th className="px-3 py-2 text-start">Uploaded</th>
                <th className="px-3 py-2 text-start">Actions</th>
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className="border-t border-outline-variant">
                  <td className="px-3 py-2">
                    <Link href={`/documents/${d.id}`} className="font-medium hover:underline">
                      {d.filename}
                    </Link>
                  </td>
                  <td className="px-3 py-2 text-on-surface-variant">{d.mimeType}</td>
                  <td className="px-3 py-2 text-on-surface-variant">{d.entityType}</td>
                  <td className="px-3 py-2">{formatBytes(d.sizeBytes)}</td>
                  <td className="px-3 py-2">{formatDate(d.createdAt)}</td>
                  <td><DeleteDocument file={d}/></td>
                </tr>
              ))}
            </tbody>
          </table>
        </CRMTableShell>
      )}
    </CRMModuleShell>
  );
}
