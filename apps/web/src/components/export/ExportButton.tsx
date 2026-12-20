'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

interface ExportButtonProps {
  module: string;
  filters?: Record<string, unknown>;
}

export function ExportButton({ module, filters }: ExportButtonProps) {
  const [format, setFormat] = useState<'csv' | 'xlsx'>('csv');
  const [loading, setLoading] = useState(false);

  async function onExport(format: 'csv' | 'xlsx') {
    setLoading(true);
    try {
      const token = useAuthStore.getState().accessToken;
      const authHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      const res = await fetch('/api/export/' + module, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ filters, format: format === 'xlsx' ? 'json' : format }),
      });
      if (!res.ok) throw new Error('Check your permissions or narrow the filters.');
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
      {['leads', 'deals', 'contacts', 'accounts', 'tasks', 'activities', 'tickets', 'custom-records'].includes(module) &&
        <select aria-label="Export format" className="rounded-md border border-outline-variant bg-surface px-2 py-1.5 text-sm"
          value={format} disabled={loading} onChange={event => setFormat(event.target.value === 'xlsx' ? 'xlsx' : 'csv')}>
          <option value="csv">CSV</option>
          <option value="xlsx">Excel</option>
        </select>}
      <button
        disabled={loading}
        type="button" onClick={() => onExport(format)}
        className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm text-on-surface hover:bg-surface-container-low disabled:opacity-50"
      >
        <Download className="h-3.5 w-3.5" />
        {loading ? 'Exporting...' : 'Export'}
      </button>
    </div>
  );
}
