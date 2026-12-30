'use client';

import { useAuthStore } from '@/stores/auth.store';
import { useState } from 'react';
import { Download, FileJson, Upload } from 'lucide-react';
import { notify } from '@/lib/toast';
import { useBff } from '@/lib/use-bff';
import { PrimaryButton, SetupHeader } from '@/components/settings/setup-ui';

type Preview = {
  mode: 'DRY_RUN' | 'APPLY';
  totals: {created:number;updated:number;skipped:number};
  diff: Record<string,{create:string[];update:string[];skip:string[]}>;
};

export default function ConfigExportImportPage() {
  const viewer = useAuthStore(s=>[s.userId,s.tenantId].join('/'));
  return <WorkspaceFiles key={viewer}/>;
}

function WorkspaceFiles() {
  const writable=useAuthStore(s=>s.hasPermission('settings:update'));
  const { get, post } = useBff();
  const [exporting, setExporting] = useState(false);
  const [bundle, setBundle] = useState<Record<string,unknown> | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);

  const doExport = async () => {
    setExporting(true);
    const res = await get('/bff/metadata/config/export');
    setExporting(false);
    if (!res.ok || !res.data) return notify.error('Export failed', res.error);
    const json = JSON.stringify(res.data, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nexus-config-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    notify.success('Configuration exported');
  };

  async function readFile(file?:File) {
    setBundle(null);
    setPreview(null);
    if(!file)return;
    setBusy(true);
    try {
      const value = JSON.parse(await file.text());
      if(typeof value?.version !== 'string' || value.version.split('.')[0] !== '1' ||
         !value.entities || Array.isArray(value.entities) || typeof value.entities !== 'object' ||
         !Object.values(value.entities).every(Array.isArray)) throw Error();
      setBundle(value);
    } catch {
      notify.error('Choose an unmodified configuration file exported from Nexus.');
    } finally { setBusy(false); }
  }

  const runImport = async (mode: 'DRY_RUN' | 'APPLY') => {
    if (!writable || busy || !bundle || (mode==='APPLY' && preview?.mode!=='DRY_RUN')) return;
    setBusy(true);
    setPreview(null);
    try {
      const res = await post<Preview>('/bff/metadata/config/import', { bundle, mode, conflict: 'SKIP' });
      if (!res.ok || !res.data?.totals || !res.data.diff || res.data.mode!==mode) {
        notify.error('Could not confirm the import. Review the configuration and preview again.', res.error);
        return;
      }
      setPreview(res.data);
      notify.success(mode === 'DRY_RUN' ? 'Review the changes below before applying them.' : 'Configuration imported');
    } finally {setBusy(false);}
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <SetupHeader
        icon={FileJson}
        title="Move workspace settings"
        description="Copy fields, modules, layouts, picklists and validation rules between workspaces."
      />

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-1 text-lg font-semibold text-on-surface">Export</h2>
        <p className="mb-4 text-sm text-on-surface-variant">
          Download this workspace&apos;s configuration to use as the import file.
        </p>
        <PrimaryButton onClick={doExport} disabled={exporting}>
          <Download className="h-4 w-4" aria-hidden /> {exporting ? 'Exporting…' : 'Export configuration'}
        </PrimaryButton>
      </section>

      {writable && <section className="space-y-4 rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="text-lg font-semibold text-on-surface">Import</h2>
        <p className="text-sm">Choose a configuration exported from Nexus. Review the changes first. Existing settings with the same names will be kept.</p>
        <label className="block text-sm">Configuration file
          <input type="file" accept=".json,application/json" disabled={busy} className="mt-2 block"
            onChange={e=>void readFile(e.currentTarget.files?.[0])}/>
        </label>
        <button type="button" disabled={busy || !bundle} className="underline disabled:opacity-50"
          onClick={()=>void runImport('DRY_RUN')}>Preview changes</button>
        {busy && <p role="status">Checking configuration…</p>}
        {preview && <div className="space-y-3">
          <h3 className="font-semibold">{preview.mode==='DRY_RUN'?'Proposed changes':'Import result'}</h3>
          <p role="status">{preview.totals.created} new · {preview.totals.updated} updated · {preview.totals.skipped} kept</p>
          {Object.entries(preview.diff).map(([group,items])=>
            <details key={group}>
              <summary className="cursor-pointer capitalize">{group.replace(/([A-Z])/g,' $1')} · {items.create.length} new · {items.skip.length} kept</summary>
              <ul className="ms-4 list-disc text-sm">
                {(['create','update','skip'] as const).map(action=>items[action].map((name,index)=>
                  <li key={action+index}>{action==='skip'?'Keep':action==='create'?'Add':'Update'} · {name}</li>))}
              </ul>
            </details>)}
          {preview.mode==='DRY_RUN' && <PrimaryButton onClick={()=>void runImport('APPLY')}
            disabled={busy || !(preview.totals.created+preview.totals.updated)}>
            <Upload className="h-4 w-4" aria-hidden/> Apply import
          </PrimaryButton>}
        </div>}
      </section>}
    </div>
  );
}
