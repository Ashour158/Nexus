'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

import { useState } from 'react';
import { Download } from 'lucide-react';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

interface ExportButtonProps {
  module: string;
  visible?: ReadonlyArray<{ id: string }>;
  selectedIds?: readonly string[];
  filters?: Record<string, unknown>;
}

export function ExportButton({ module, filters, visible, selectedIds }: ExportButtonProps) {
  const tr = useWorkspaceLabel();
  const [format, setFormat] = useState<'csv' | 'xlsx'>('csv');
  const [loading, setLoading] = useState(false);
  const [scope, setScope] = useState<'current' | 'filtered' | 'all'>('current');
  const canExport = useAuthStore(s => s.hasPermission('data:export'));
  if (!canExport) return null;
  const hasFilter = Object.entries(filters ?? {}).some(([key, value]) =>
    !['limit', 'page', 'moduleId'].includes(key) && value != null && value !== '' && value !== 'ALL');
  const current = selectedIds?.length ? selectedIds : visible?.map(row => row.id);
  const mode = scope === 'current' && !current ? (hasFilter ? 'filtered' : 'all') : scope;
  const filterLabel = module === 'leads' ? 'All matching leads' : 'Server filters only';
  const label = mode === 'current' ? selectedIds?.length ? 'Selected rows' : 'Displayed rows'
    : mode === 'filtered' ? filterLabel : 'All permitted records';

  async function onExport(format: 'csv' | 'xlsx') {
    setLoading(true);
    try {
      const token = useAuthStore.getState().accessToken;
      const authHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      const res = await fetch('/api/export/' + module, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          filters: mode === 'filtered' ? filters : { moduleId: filters?.moduleId },
          recordIds: mode === 'current' ? current : undefined,
          workbook: format === 'xlsx', format: format === 'xlsx' ? 'json' : format,
        }),
      });
      if (!res.ok) throw new Error('Check your permissions or narrow the filters.');
      const count = Number(res.headers.get('x-export-rows'));
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('No confirmed rows to download.');
      if (mode === 'current' && current?.length !== count) throw new Error('The selection changed. Refresh and try again.');
      const warning = mode === 'current' || (module === 'leads' && mode === 'filtered') ? '' : ' Local search, tabs and selection do not narrow this file.';
      if (!window.confirm(label + ' · ' + count.toLocaleString() + ' ' + module + ' · ' + format.toUpperCase() + '.' + warning + ' Download?')) return;
      let blob: Blob;
      if (format === 'xlsx') {
        const rows = await res.json() as Record<string, unknown>[];
        if (!Array.isArray(rows) || !rows.length) throw new Error('No records to export.');
        if (rows.length > 5000) throw new Error('Filter to 5,000 rows or fewer for Excel.');
        const columns = Array.from(new Set(rows.flatMap(row => Object.keys(row))));
        const { writeWorkbook } = await import('../import/workbook');
        const data = rows.map(row => columns.map(column => String(row[column] ?? '')));
        blob = new Blob([writeWorkbook([columns, ...data])], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
      } else {
        blob = await res.blob();
      }
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${module}-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      notify.success(`Export ready - downloaded ${format.toUpperCase()}`);
    } catch (err) {
      notify.error('Export failed', err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="inline-flex items-center gap-1">
      <select aria-label={tr('Export scope')} className="max-w-44 rounded-md border border-outline-variant bg-surface px-2 py-1.5 text-sm"
        value={mode} disabled={loading} onChange={event => setScope(event.target.value as typeof scope)}>
        {current && <option value="current">{selectedIds?.length ? 'Selected' : 'Displayed'} ({current.length})</option>}
        {(hasFilter || mode === 'filtered') && <option value="filtered">{filterLabel}</option>}
        <option value="all">{tr('All permitted')}</option>
      </select>
      <select aria-label={tr('Export format')} className="rounded-md border border-outline-variant bg-surface px-2 py-1.5 text-sm"
        value={format} disabled={loading} onChange={event => setFormat(event.target.value === 'xlsx' ? 'xlsx' : 'csv')}>
        <option value="csv">CSV</option>
        <option value="xlsx">Excel</option>
      </select>
      <button
        disabled={loading || (mode === 'current' && (!current?.length || current.length > 5000))}
        type="button" onClick={() => onExport(format)}
        className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm text-on-surface hover:bg-surface-container-low disabled:opacity-50"
      >
        <Download className="h-3.5 w-3.5" />
        {tr(loading ? 'Exporting...' : 'Export')}
      </button>
    </div>
  );
}
