'use client';

import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useUpdateOnboarding } from '@/hooks/use-onboarding';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { reconcileImport, selectedImportRows, starters, starterCsv, accountDirectory, restorePhones, uploadCsv, type AccountRef, targets, mappingError, suggestTarget, readCsv, importState, rejectedCsv, type EntityType, type ImportJob } from '@/lib/migration';

function importHeaders(): HeadersInit {
  const token = useAuthStore.getState().accessToken;
  return token ? { Authorization: 'Bearer ' + token } : {};
}

type Review = { row: number; review: { keyHash: string; fields: string[]; updatedAt: string } };
type MigrationSource = 'salesforce' | 'hubspot' | 'csv';
type MigrationStep = 'source' | 'upload' | 'mapping' | 'preview' | 'importing' | 'done';
interface ColumnMapping {
  sourceField: string;
  nexusField: string;
}

function downloadCsv(content: string, name: string) {
  const url = URL.createObjectURL(new Blob(['\uFEFF', content], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.download = name;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function workbookFile(selected: File) {
  const data = await selected.arrayBuffer();
  const worker = new Worker(new URL('./workbook.worker.ts', import.meta.url), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [headers, ...rows] = await new Promise<string[][]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Workbook took too long to read.')), 12_000);
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.rows);
      worker.onerror = () => reject(new Error('Workbook could not be loaded.'));
      worker.postMessage(data, [data]);
    });
    const csv = uploadCsv({ headers: headers!, rows });
    const file = new File([csv], selected.name.replace(/\.xlsx$/i, '.csv'), { type: 'text/csv' });
    if (file.size > 5_000_000) throw new Error('The worksheet exceeds 5 MB of text.');
    return file;
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

function CompanyDirectory() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function download() {
    setBusy(true);
    setError('');
    try {
      const csv = await accountDirectory(page =>
        apiClients.accounts.get<{ data: AccountRef[]; totalPages: number }>('/accounts', { params: { page, limit: 100 } }));
      downloadCsv(csv, 'nexus-company-ids.csv');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not download company IDs. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="my-3 rounded-lg bg-surface-container-low p-3 text-sm">
      <button className="font-medium text-primary underline" type="button" disabled={busy} onClick={download}>
        {busy ? 'Preparing company IDs…' : 'Download company IDs'}
      </button>
      <p className="mt-1 text-on-surface-variant">Match by company name and website. Copy each accountId into your CSV before uploading it. Check similar names carefully.</p>
      {error && <p role="alert" className="mt-1 text-error">{error}</p>}
    </div>
  );
}

export function MigrationWizard({ onClose, initialEntity = 'contacts', onImported }: { onClose?: () => void; initialEntity?: EntityType; onImported?: () => void }) {
  const [step, setStep] = useState<MigrationStep>(onClose ? 'upload' : 'source');
  const [source, setSource] = useState<MigrationSource>('salesforce');
  const [entityType, setEntityType] = useState<EntityType>(initialEntity);
  const [mappings, setMappings] = useState<ColumnMapping[]>([]);
  const [csv, setCsv] = useState<ReturnType<typeof readCsv>>({ headers: [], rows: [] });
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState('');
  const [status, setJob] = useState<ImportJob | null>(null);
  const setup = useUpdateOnboarding();
  const { mutate: updateOnboarding } = setup;
  const qc = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [rejections, setRejections] = useState<{ row: number; error: string }[]>([]);
  const [matches, setMatches] = useState<Array<{ row: number; originalRow?: number; reason: string }>>([]);
  const [updates, setUpdates] = useState<Review[]>([]);
  const [applyUpdates, setApplyUpdates] = useState(false);
  const [receipt, setReceipt] = useState<{ row: number; fields: string[]; state: string }[]>([]);
  const [reversing, setReversing] = useState(false);
  const [skip, setSkip] = useState(true);
  const [leadFields,setLeadFields]=useState<string[]>([]);
  useEffect(()=>{
    if(entityType!=='leads')return;
    let active=true;
    void apiClients.leads.get<{apiKey:string}[]>('/custom-fields',{params:{entityType:'lead'}})
      .then(fields=>{if(active && Array.isArray(fields))setLeadFields(fields.map(field=>'customFields.'+field.apiKey))})
      .catch(()=>undefined);
    return ()=>{active=false};
  },[entityType]);
  const nexusFields = [...targets[entityType], ...(entityType==='leads'?leadFields:[]), 'externalId'];
  const invalid = mappingError(entityType, mappings.map(m => m.nexusField));
  const prepared = useMemo(() => restorePhones(csv, mappings.map(m => m.nexusField)), [csv, mappings]);
  const pending = useMemo(() => {
    const blocked = new Set(skip ? matches.map(m => m.row) : []);
    if (applyUpdates) updates.forEach(change => blocked.delete(change.row));
    rejections.forEach(item => blocked.add(item.row));
    return selectedImportRows(prepared, blocked);
  }, [prepared, matches, skip, updates, applyUpdates, rejections]);
  const skipped = prepared.rows.length - pending.rows.length - rejections.length;
  const job = status && (step === 'done' ? reconcileImport(status, pending, rejections) : status);
  const previewRows = pending.rows.slice(0, 3).map(row => Object.fromEntries(csv.headers.map((h, i) => [h, row[i]])));
  const importProgress = job?.totalRows ? Math.round((job.imported + job.failed) * 100 / job.totalRows) : 0;
  const outcome = job && importState(job);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    e.target.value = '';
    if (!selected || checking) return;
    setChecking(true);
    try {
      if (selected.size > 5_000_000) throw new Error('Choose a CSV or XLSX up to 5 MB.');
      const upload = /\.xlsx$/i.test(selected.name) ? await workbookFile(selected) : selected;
      const parsed = readCsv(new TextDecoder('utf-8', { fatal: true }).decode(await upload.arrayBuffer()));
      if (parsed.rows.length > 5000) throw new Error('Choose up to 5,000 rows per upload.');
      setMatches([]);
      setSkip(true);
      setFile(upload);
      setCsv(parsed);
      setMappings(parsed.headers.map(sourceField => ({ sourceField, nexusField: suggestTarget(entityType, sourceField) })));
      setError('');
      setStep('mapping');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the file.');
    } finally { setChecking(false); }
  };

  function uploadBody(original: File, data: ReturnType<typeof readCsv>) {
    const form = new FormData();
    form.append('file', data === csv ? original : new File([uploadCsv(data)], original.name, { type: 'text/csv' }));
    form.append('entityType', entityType);
    form.append('mapping', JSON.stringify(Object.fromEntries(mappings.filter(m => m.nexusField).map(m => [m.sourceField, m.nexusField]))));
    return form;
  }

  async function preview() {
    if (!file || invalid || checking) return;
    setChecking(true);
    setError('');
    try {
      const form = uploadBody(file, prepared);
      form.append('preview', 'true');
      const response = await fetch('/api/data/imports', { method: 'POST', headers: importHeaders(), body: form });
      const body = await response.json();
      if (!response.ok || !Array.isArray(body?.data?.duplicates) || body.data.totalRows !== prepared.rows.length) {
        throw new Error(body.error?.message || body.error || 'Could not verify all rows.');
      }
      setUpdates((body.data.changes ?? []).filter((item: Review) => item.review?.fields?.length));
      setApplyUpdates(false);
      setReceipt([]);
      setRejections(body.data.invalid ?? []);
      setMatches(body.data.duplicates);
      setSkip(true);
      setStep('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check duplicates. Try again.');
    } finally { setChecking(false); }
  }

  async function loadChanges(reverse: boolean) {
    if (reverse && !window.confirm('Restore updated fields? New records remain. Later edits will be preserved.')) return;
    setReversing(true);
    try {
      const res = await fetch('/api/data/imports/' + encodeURIComponent(jobId) + '/changes', {
        method: reverse ? 'POST' : 'GET', headers: { ...importHeaders(), 'Content-Type': 'application/json' },
        cache: 'no-store', ...(reverse && { body: JSON.stringify({ reverseUpdates: true }) }),
      });
      const body = await res.json();
      if (!res.ok || !Array.isArray(body.data)) throw new Error();
      setReceipt(body.data);
      if (reverse) void qc.invalidateQueries({ queryKey: [entityType] });
    } catch { setError('Could not verify changes. Reload the receipt before retrying.'); }
    finally { setReversing(false); }
  }

  const handleStartImport = async () => {
    if (!file || invalid) return;
    setJob(null);
    setJobId('');
    setStep('importing');
    setError('');
    const formData = uploadBody(file, pending);
    if (applyUpdates) formData.append('reviews', JSON.stringify(updates.map(change => change.review)));
    try {
      const res = await fetch('/api/data/imports', { method: 'POST', headers: importHeaders(), body: formData });
      const result = await res.json();
      if (!res.ok || !result.jobId) {
        throw new Error(result.error?.message || result.error || 'No job ID received. Verify before resubmitting.');
      }
      setJobId(result.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not confirm upload. Verify before resubmitting.');
      setStep('preview');
    }
  };

  useEffect(() => {
    if (!jobId || step !== 'importing' || error) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const res = await fetch('/api/data/imports/' + encodeURIComponent(jobId), { cache: 'no-store', headers: importHeaders(), signal: controller.signal });
        const body = await res.json();
        const status = body.data as ImportJob | undefined;
        if (!res.ok || !status || !['PENDING', 'PROCESSING', 'FAILED', 'COMPLETED'].includes(status.status)) {
          throw new Error('Status unavailable');
        }
        if (stopped) return;
        const snapshot = { ...status, imported: status.imported ?? 0, failed: status.failed ?? 0,
          totalRows: status.totalRows ?? 0, errors: Array.isArray(status.errors) ? status.errors : [] };
        setJob(snapshot);
        if (importState(snapshot) === 'running') {
          timer = setTimeout(poll, 1500);
        } else {
          setStep('done');
          if (snapshot.imported) {
            void qc.invalidateQueries({ queryKey: [entityType] });
            onImported?.();
          }
          if (!onClose && !rejections.length && importState(snapshot) === 'complete') updateOnboarding({ steps: { import: true } });
        }
      } catch {
        if (!stopped) setError('Status unavailable. The job may still be running.');
      }
    };
    void poll();
    return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [jobId, step, error, entityType, qc, updateOnboarding, onClose, onImported, rejections.length]);

  const downloadRejected = () => {
    const content = job && rejectedCsv(prepared, job);
    if (!content) return;
    downloadCsv(content, entityType + '-rejected.csv');
  };

  return (
    <div className="max-w-2xl p-6">
      {!onClose && <>
      <h1 className="mb-2 text-xl font-semibold text-on-surface">CRM Migration Wizard</h1>
      <p className="mb-6 text-sm text-on-surface-variant">
        Import leads, contacts, accounts and deals from Salesforce, HubSpot, or CSV exports
      </p>

      </>}
      {error && <p className="mb-3 text-error" role="alert">{error}</p>}
      {setup.isError && (
        <div role="alert" className="mb-4 rounded-lg border border-outline-variant p-3 text-sm">
          Your import succeeded, but setup progress could not be saved. You do not need to import again.{' '}
          <button className="text-primary underline" onClick={() => updateOnboarding({ steps: { import: true } })}>
            Retry saving progress
          </button>
        </div>
      )}
      <div className="mb-8 flex flex-wrap items-center gap-2">
        {(['source', 'upload', 'mapping', 'preview', 'importing', 'done'] as MigrationStep[]).map(
          (s, i) => (
            <div key={s} className="flex items-center gap-2">
              <div
                className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold ${
                  step === s
                    ? 'bg-primary text-white'
                    : ['source', 'upload', 'mapping', 'preview', 'importing', 'done'].indexOf(step) >
                        i
                      ? 'bg-success text-white'
                      : 'bg-surface-container-highest text-on-surface-variant'
                }`}
              >
                {i + 1}
              </div>
              {i < 5 ? <div className="h-0.5 w-6 bg-surface-container-highest" /> : null}
            </div>
          )
        )}
      </div>

      {step === 'source' ? (
        <div>
          <h2 className="mb-4 font-semibold text-on-surface">Choose source CRM</h2>
          <div className="mb-4 grid sm:grid-cols-3 gap-3">
            {([
              { id: 'salesforce', label: 'Salesforce', desc: 'Export as CSV from reports' },
              { id: 'hubspot', label: 'HubSpot', desc: 'Export from contacts or companies' },
              { id: 'csv', label: 'CSV or Excel', desc: 'Plain text or XLSX file' },
            ] as const).map((src) => (
              <button
                key={src.id}
                type="button"
                onClick={() => setSource(src.id)}
                className={`rounded-xl border-2 p-4 text-start ${
                  source === src.id ? 'border-primary bg-primary-container' : 'border-outline-variant'
                }`}
              >
                <div className="text-sm font-medium text-on-surface">{src.label}</div>
                <div className="mt-1 text-xs text-on-surface-variant">{src.desc}</div>
              </button>
            ))}
          </div>
          <div className="mb-4 flex flex-wrap gap-3">
            <button type="button" onClick={() => setEntityType('leads')}
              className={entityType === 'leads' ? 'rounded-lg bg-primary px-4 py-2 text-sm text-on-primary' : 'rounded-lg bg-surface-container-high px-4 py-2 text-sm text-on-surface-variant'}>Leads</button>
            <button
              type="button"
              onClick={() => setEntityType('contacts')}
              className={`rounded-lg px-4 py-2 text-sm font-medium ${
                entityType === 'contacts' ? 'bg-primary text-white' : 'bg-surface-container-high text-on-surface-variant'
              }`}
            >
              Contacts
            </button>
            <button
              type="button"
              onClick={() => setEntityType('accounts')}
              className={`rounded-lg px-4 py-2 text-sm font-medium ${
                entityType === 'accounts' ? 'bg-primary text-white' : 'bg-surface-container-high text-on-surface-variant'
              }`}
            >
              Accounts / Companies
            </button>
            <button
              type="button" onClick={() => setEntityType('deals')}
              className={entityType === 'deals' ? 'rounded-lg bg-primary px-4 py-2 text-sm text-on-primary' : 'rounded-lg bg-surface-container-high px-4 py-2 text-sm text-on-surface-variant'}
            >
              Deals
            </button>
            {(['tasks', 'activities'] as const).map(name => (
              <button key={name} type="button" onClick={() => setEntityType(name)}
                className={entityType === name ? 'rounded-lg bg-primary px-4 py-2 text-sm text-on-primary' : 'rounded-lg bg-surface-container-high px-4 py-2 text-sm text-on-surface-variant'}>
                {name === 'tasks' ? 'Tasks' : 'Activities'}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setStep('upload')}
            className="rounded-lg bg-primary px-5 py-2 text-sm font-medium text-white"
          >
            Next: Upload File
          </button>
        </div>
      ) : null}

      {((entityType !== 'accounts' && entityType !== 'leads' && (step === 'upload' || step === 'mapping')) ||
        (entityType === 'accounts' && step === 'done' && !!job?.imported)) && <CompanyDirectory />}

      {step === 'upload' ? (
        <div>
          <h2 className="mb-2 font-semibold text-on-surface">Upload your {entityType} CSV or Excel file</h2>
          <section className="my-4 space-y-2 text-sm">
            <h3 className="font-medium">Download a starter CSV for {entityType}</h3>
            <p className="text-xs text-on-surface-variant">Replace the example row with your data. Use one sheet with all cells formatted as text. Upload up to 5,000 rows or 5 MB.</p>
            <p className="text-xs text-on-surface-variant">Give each row a unique externalId from your source, such as sales-42. Keep it on retries to prevent duplicate records. If you have no source IDs, skip the column when mapping.</p>
            <div className="flex flex-wrap gap-3">
              <button type="button" className="text-primary underline" onClick={async () => {
                try {
                  const { writeWorkbook } = await import('./workbook');
                  const sample = readCsv(starterCsv(entityType, starters[0]!));
                  const bytes = writeWorkbook([sample.headers, ...sample.rows]);
                  const link = document.createElement('a');
                  link.href = URL.createObjectURL(new Blob([bytes]));
                  link.download = entityType + '-v1.xlsx';
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
                } catch { setError('Could not prepare workbook.'); }
              }}>Excel template</button>
              {starters.map(example => (
                <button type="button" key={example.label} className="text-primary underline"
                  onClick={() => downloadCsv(starterCsv(entityType, example), entityType + '-' + example.industry + '.csv')}>
                  {example.label}
                </button>
              ))}
            </div>
          </section>
          <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-outline-variant p-10">
            <span className="text-sm font-medium text-on-surface-variant">{checking ? 'Reading file…' : 'Click to upload CSV or XLSX'}</span>
            <input aria-label="Choose CSV" type="file" accept=".csv,.xlsx" disabled={checking} className="hidden" onChange={handleFileUpload} />
          </label>
          {!onClose && <button className="mt-3 text-primary" disabled={checking} onClick={() => { setError(''); setStep('source'); }}>Change destination</button>}
        </div>
      ) : null}

      {step === 'mapping' ? (
        <div>
          <h2 className="mb-1 font-semibold text-on-surface">Map your fields</h2>
          <p className="mb-3 text-sm text-on-surface-variant">
            You’ll own the imported {entityType}. Map externalId to prevent repeat creates. Use a stable source prefix. Review changed fields and choose whether to update matching records.
            {entityType === 'deals' && ' Map name, accountId, amount and currency. Use YYYY-MM-DD for expectedCloseDate. Omit pipelineId and stageId to use the first open stage of the default pipeline. The stage sets the probability.'}
            {(entityType === 'tasks' || entityType === 'activities') &&
              ' Map subject and an existing accountId. Use YYYY-MM-DD (midnight UTC) or a UTC timestamp for dueDate. Priority may be LOW, NORMAL, HIGH or URGENT.'}
            {entityType === 'activities' && ' Map type to TASK, CALL or FOLLOW_UP.'}
            {entityType === 'contacts' && ' Use first and last names and the existing Nexus company ID for each contact.'}
          </p>
          <div className="max-h-80 space-y-2 overflow-y-auto pe-1">
            {mappings.map((m, i) => (
              <div key={`${m.sourceField}-${i}`} className="flex items-center gap-3">
                <span className="flex-1 rounded border border-outline-variant bg-surface-container-low px-2 py-1.5 font-mono text-sm text-on-surface">
                  {m.sourceField}
                </span>
                <select
                  className="flex-1 rounded-lg border border-outline-variant px-3 py-1.5 text-sm"
                  disabled={checking} aria-label={m.sourceField} value={m.nexusField}
                  onChange={(e) => {
                    const next = [...mappings];
                    next[i] = { ...m, nexusField: e.target.value };
                    setMappings(next);
                  }}
                >
                  <option value="">(Skip this column)</option>
                  {nexusFields.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          {invalid && <p className="mt-3 text-sm text-on-surface-variant">{invalid}</p>}
          <div className="mt-4 flex gap-3">
            <button
              type="button"
              disabled={checking} onClick={() => setStep('upload')}
              className="rounded-lg bg-surface-container-high px-4 py-2 text-sm text-on-surface"
            >
              Back
            </button>
            <button
              type="button"
              disabled={checking || Boolean(invalid)} onClick={preview}
              className="rounded-lg bg-primary px-4 py-2 text-sm text-white"
            >
              {checking ? 'Checking duplicates…' : 'Preview Import'}
            </button>
          </div>
        </div>
      ) : null}

      {step === 'preview' ? (
        <div>
          <h2 className="mb-1 font-semibold text-on-surface">Preview {entityType} · {pending.rows.length} of {csv.rows.length} selected</h2>
          <p className="text-sm text-on-surface-variant">Checked against this file and visible CRM records. Showing up to three selected rows.</p>
          <div className="my-3 rounded-lg border border-outline-variant p-3 text-sm">
            {rejections.length > 0 && <div className="mb-3 space-y-1">
              <p>Invalid rows held for repair · {rejections.length}. Only selected rows will be submitted.</p>
              <ul className="max-h-36 overflow-auto">
                {rejections.map(item => <li key={item.row}>Row {item.row} · {item.error}</li>)}
              </ul>
              <button className="text-primary underline" onClick={() => {
                const report = rejectedCsv(prepared, { status: 'COMPLETED', totalRows: csv.rows.length, imported: 0,
                  failed: rejections.length, errors: rejections });
                if (report) downloadCsv(report, entityType + '-invalid.csv');
              }}>Download invalid rows</button>
              <button type="button" className="ms-3 text-primary underline" onClick={() => setStep('upload')}>Replace file before import</button>
            </div>}
            {updates.length > 0 && <div className="mb-4">
              <label className="flex items-center gap-2 font-semibold">
                <input type="checkbox" checked={applyUpdates} onChange={e => setApplyUpdates(e.target.checked)} />
                Apply {updates.length} external ID updates
              </label>
              <p>Only the fields below will change. Links and blank cells stay as they are. You can undo these updates from the receipt.</p>
              <ul className="max-h-40 overflow-auto">
                {updates.map(change => <li key={change.row}>Row {change.row} · {change.review.fields.join(', ')}</li>)}
              </ul>
            </div>}
            <p role="status">{matches.length} possible duplicates</p>
            {matches.length > 0 && <>
              <label className="my-2 flex items-center gap-2">
                <input type="checkbox" checked={skip} onChange={e => setSkip(e.target.checked)} />
                Skip flagged rows{applyUpdates ? ' except selected updates' : ''}
              </label>
              <ul className="max-h-36 overflow-auto text-xs">
                {matches.map(match => <li key={match.row} className="py-1">Row {match.row} · {match.reason} · {match.originalRow ?
                  'matches row ' + match.originalRow : 'already in CRM'}</li>)}
              </ul>
              <button type="button" className="mt-2 text-primary underline" onClick={() => {
                const report = rejectedCsv(prepared, { status: 'COMPLETED', totalRows: csv.rows.length, imported: 0,
                  failed: matches.length, errors: matches.map(m => ({ row: m.row, error: m.reason })) });
                if (report) downloadCsv(report, entityType + '-possible-duplicates.csv');
              }}>Download flagged rows</button>
            </>}
          </div>
          <div className="mb-4 overflow-x-auto">
            <table className="w-full overflow-hidden rounded-lg border border-outline-variant text-xs">
              <thead className="bg-surface-container-low">
                <tr>
                  {mappings
                    .filter((m) => m.nexusField)
                    .map((m, i) => (
                      <th key={`${m.nexusField}-${i}`} className="px-3 py-2 text-start font-medium text-on-surface-variant">
                        {m.nexusField}
                      </th>
                    ))}
                </tr>
              </thead>
              <tbody>
                {previewRows.map((row, i) => (
                  <tr key={i} className="border-t border-outline-variant">
                    {mappings.filter((m) => m.nexusField).map((m) => (
                      <td key={m.sourceField} className="px-3 py-2 text-on-surface">
                        {row[m.sourceField] || '-'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => { setError(''); setStep('mapping'); }}
              className="rounded-lg bg-surface-container-high px-4 py-2 text-sm text-on-surface"
            >
              Edit Mapping
            </button>
            <button
              type="button"
              disabled={!pending.rows.length} onClick={handleStartImport}
              className="rounded-lg bg-success px-4 py-2 text-sm font-medium text-white"
            >
              Start Import
            </button>
          </div>
        </div>
      ) : null}

      {step === 'importing' ? (
        <div className="py-8 text-center">
          <h2 className="mb-3 font-semibold text-on-surface">Importing {entityType}…</h2>
          <p>Job {jobId}</p>
          {error && <button onClick={() => setError('')} className="text-primary underline">Retry status</button>}
          <div className="mb-2 h-3 w-full overflow-hidden rounded-full bg-surface-container-high">
            <div
              className="h-full rounded-full bg-primary transition-all duration-500"
              style={{ width: `${importProgress}%` }}
            />
          </div>
          <p className="text-sm text-on-surface-variant">{importProgress}% complete</p>
        </div>
      ) : null}

      {step === 'done' && job && (
        <section className="space-y-4" aria-live="polite">
          <h2 className="text-xl font-semibold">
            {outcome === 'complete' ? 'Import complete' : outcome === 'partial' ? 'Partially imported' : 'Import failed'}
          </h2>
          <p>{job.imported} of {job.totalRows} {entityType} imported · {job.failed} failed</p>
          {applyUpdates && <div className="space-y-2">
            <button className="text-primary underline" disabled={reversing} onClick={() => void loadChanges(false)}>View update receipt</button>
            {receipt.length > 0 && <>
              <ul className="max-h-48 overflow-auto">{receipt.map(row => <li key={row.row}>
                Row {pending.sourceLine(row.row)} · {row.fields.join(', ')} · {row.state}
              </li>)}</ul>
              {receipt.some(row => row.state === 'APPLIED') && <button disabled={reversing}
                className="text-primary underline" onClick={() => void loadChanges(true)}>Undo updates</button>}
              {receipt.some(row => row.state === 'REVIEW' || row.state === 'PENDING') &&
                <p>Check these rows in the CRM. A later edit or an unconfirmed response requires review.</p>}
            </>}
          </div>}
          {skipped > 0 && <p>Possible duplicates skipped · {skipped}. Row numbers refer to the original file.</p>}
          <p className="text-xs text-on-surface-variant">Job {jobId}</p>
          {job.errors.length > 0 && <ul className="max-h-48 overflow-auto rounded-md border border-outline-variant p-3">
            {job.errors.map(({ row, error }, i) => <li key={i}>{row ? 'Row ' + row + ' · ' : ''}{error}</li>)}
          </ul>}
          {outcome !== 'complete' && (
            <>
              <p>Correct and upload only rejected rows to avoid duplicating accepted records.</p>
              {job.failed > 0 && (job.errors.length === job.failed
                ? <button onClick={downloadRejected} className="text-primary underline">Download rejected rows</button>
                : <p>Only the first {job.errors.length} errors are available. Reconcile the file before retrying.</p>)}
            </>
          )}
          <div className="flex flex-wrap gap-3">
            {job.imported > 0 && (onClose
              ? <button className="text-primary" onClick={onClose}>View {entityType}</button>
              : <a className="text-primary" href={'/' + entityType}>View {entityType}</a>)}
            <button className="rounded-md bg-primary px-4 py-2 text-on-primary" onClick={() => {
              setJob(null);
              setJobId('');
              setFile(null);
              setMappings([]);
              setCsv({ headers: [], rows: [] });
              setStep(onClose || outcome !== 'complete' ? 'upload' : 'source');
            }}>{outcome === 'complete' ? 'Import another file' : 'Upload corrected CSV'}</button>
          </div>
        </section>
      )}
    </div>
  );
}
