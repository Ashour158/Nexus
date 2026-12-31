'use client';

import { useAuthStore } from '@/stores/auth.store';
import { useCallback, useEffect, useState, useRef } from 'react';
import { breakdown, reportLabel } from './breakdown';
import { SavedDelivery } from './saved-delivery';
import { CrmBuilder, ExportReport, heading } from './crm-builder';
import { ReportingIntegrity } from '@/components/ReportingIntegrity';
import { BarChart3 } from 'lucide-react';
import {
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMSidePanel,
  CRMTableShell,
} from '@/components/ui/crm';

interface ReportData {
  id: string;
  name: string;
  description?: string;
  type: string;
  groupBy?:string;
  ownerId?:string;
  isShared?:boolean;
  objectType?:string;
  total?:number;
  data: Record<string, unknown>[];
  updatedAt: string;
}

export default function ReportingPage() {
  const allowed = useAuthStore(s => s.hasPermission('settings:read'));
  const actor = useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
  if (!allowed) return (
    <section className="space-y-2 p-6">
      <h1 className="text-xl font-semibold">Saved reports</h1>
      <p role="alert">Viewing saved report definitions requires workspace settings access.</p>
    </section>
  );
  return <AuthorizedReportingPage key={actor} />;
}

function AuthorizedReportingPage() {
  const token=useAuthStore(s=>s.accessToken);
  const [attempt,retry]=useState(0);
  const [runError,setRunError]=useState('');
  const request=useRef(0);
  const pending=useRef<string|null>(null);
  const [running,busy]=useState(false);
  const [offset,page]=useState(0);
  const [group,groupBy]=useState('');
  const [filter,select]=useState<string|null>(null);
  const [reports, setReports] = useState<ReportData[]>([]);
  const [activeReport, setActiveReport] = useState<ReportData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);

  const handleSelectReport = useCallback(async (report: ReportData,start=0) => {
    const seq=++request.current;
    busy(true); page(start);groupBy('');select(null);
    // Show the list row immediately so the panel reflects the click even if the
    // run below is slow or fails — previously a failed drill-in left the
    // previous report on screen with no indication anything had happened.
    setRunError('');
    setActiveReport({...report,data:[]});
    try {
      const res = await fetch(`/api/reporting/reports/${encodeURIComponent(report.id)}?offset=${start}&limit=500`,{cache:'no-store',headers:token?{Authorization:'Bearer '+token}:{}});
      if (!res.ok) throw new Error();
      const full = await res.json();
      // Unwrap the envelope. Storing `full` put { success, data } into state, so
      // every field read (`activeReport.rows`, `.name`) was undefined and the
      // table always fell through to its "no data" branch.
      if (full?.data?.id !== report.id || !Array.isArray(full.data.data)) throw new Error();
      if(request.current!==seq)return;
      groupBy(full.data.groupBy ?? '');
      setActiveReport(previous=>previous?.id===report.id?full.data:previous);
    } catch {
      if(request.current===seq)setRunError('Could not run the selected report. Select it again to retry.');
    } finally {if(request.current===seq)busy(false);}
  }, [token]);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError('');
    fetch('/api/reporting/reports',{signal:ctrl.signal,cache:'no-store',headers:token?{Authorization:'Bearer '+token}:{}})
      .then((r) => {
        if (!r.ok) throw new Error(r.status === 403 ? 'Your role cannot view reports.' : 'Reports are temporarily unavailable.');
        return r.json();
      })
      .then((d) => {
        if(ctrl.signal.aborted)return;
        const list = d.data?.data ?? d.data;
        if(!Array.isArray(list))throw new Error('Saved reports are unavailable.');
        setReports(list);
        setActiveReport(null);
        if(pending.current){
          const saved=list.find((r:ReportData)=>r.id===pending.current);
          if(!saved)throw Error('Report saved. Refresh to load it.');
          pending.current=null;
          void handleSelectReport(saved);
        }
        setLoading(false);
      })
      .catch((error: Error) => {
        if(ctrl.signal.aborted)return;
        setLoadError(error.message);
        setLoading(false);
      });
    return ()=>ctrl.abort();
  }, [token,attempt,handleSelectReport]);

  if (loadError) return <p className="p-6" role="alert">{loadError} <button className="underline" onClick={()=>retry(n=>n+1)}>Retry</button></p>;

  const data=activeReport?.data??[];
  const columns=Array.from(new Set(data.flatMap(row=>Object.keys(row))));
  const chart = group ? breakdown(data, group, activeReport?.groupBy) : null;
  const display = reportLabel;
  const visible=filter===null?data:data.filter(row=>display(row[group])===filter);
  return (
    <CRMModuleShell
      sidebar={
      <CRMSidePanel title="Reports">
        <a className="block p-2 font-medium text-primary underline" href="/analytics/reports/builder">Open analytics builder</a>
        <CrmBuilder key={attempt} onSaved={id=>{request.current++; pending.current=id; retry(n=>n+1)}}/>
        {runError && <p role="alert">{runError}</p>}
        <div className="space-y-1">
          {loading
            ? [1, 2, 3].map((i) => <div key={i} className="h-10 animate-pulse rounded-lg bg-surface-container-high" />)
            : reports.map((r) => (
                <button
                  key={r.id}
                  onClick={() => handleSelectReport(r)}
                  className={`w-full rounded-lg px-3 py-2 text-start text-sm ${
                    activeReport?.id === r.id
                      ? 'bg-primary-container font-medium text-primary'
                      : 'text-on-surface-variant hover:bg-surface-container-high'
                  }`}
                >
                  {r.name}
                </button>
              ))}
          {!loading && reports.length === 0 ? <p className="px-2 text-xs text-on-surface-variant">No reports yet</p> : null}
        </div>
      </CRMSidePanel>
      }
    >
        <ReportingIntegrity />
        {!activeReport ? (
          <>
            <CRMPageHeader icon={BarChart3} title="Reports" />
            <CRMEmptyState
              icon={BarChart3}
              title="Select a report"
              description="Choose a report from the sidebar to view its data"
            />
          </>
        ) : (
          <div>
            <CRMPageHeader
              icon={BarChart3}
              title={activeReport.name}
              description={activeReport.description}
              badges={<span className="text-xs text-on-surface-variant">Updated {new Date(activeReport.updatedAt).toLocaleDateString()}</span>}
            />
            <SavedDelivery key={activeReport.id} report={activeReport}/>
            {running?<p role="status">Running report…</p>:runError?null:data.length>0 ? (<>
              <ExportReport key={activeReport.id} id={activeReport.id}/>
              {activeReport.groupBy && <p className="my-2 text-sm">Counts by {heading(activeReport.groupBy)} include every matching record, across all pages.</p>}
              <div className="my-4 flex flex-wrap items-center gap-4 text-sm">
                <span>{offset+1}–{offset+data.length} of {activeReport.total??data.length}</span>
                <button disabled={!offset} onClick={()=>handleSelectReport(activeReport,Math.max(0,offset-500))}>Previous</button>
                <button disabled={offset+data.length>=(activeReport.total??0)} onClick={()=>handleSelectReport(activeReport,offset+500)}>Next</button>
                <label>Break down this page by <select className="rounded border p-2" value={group} onChange={e=>{groupBy(e.target.value);select(null)}}>
                  <option value="">Choose column</option>{columns.filter(c=>!activeReport.groupBy || c===activeReport.groupBy).map(c=><option key={c} value={c}>{c.replace(/_/g,' ')}</option>)}
                </select></label>
              </div>
              {group && !chart && <p role="alert">The report has incomplete counts. Check the source before using this breakdown.</p>}
              {chart && <section aria-label="Row counts on this page" className="space-y-2 rounded border p-4">
                <h2>Top groups on this page · {filter===null ? chart.total : chart.counts.get(filter)} of {chart.total} records</h2>
                {chart.top.map(([label,count])=>
                  <button type="button" key={label} aria-label={label+', '+count+' records'} className="grid w-full grid-cols-[30%_1fr_auto] items-center gap-3 text-start text-sm" aria-pressed={filter===label}
                    onClick={()=>select(filter===label?null:label)}>
                    <span className="truncate" title={label}>{label}</span>
                    <span className="rounded bg-surface-container"><span className={filter===label?'block h-3 rounded bg-primary':'block h-3 rounded bg-teal-600'} style={{width:(chart.total ? 100*count/chart.total : 0)+'%'}}/></span>
                    <span>{count}</span>
                  </button>)}
                {filter!==null && <button onClick={()=>select(null)} className="text-primary underline">Clear filter</button>}
              </section>}
              <CRMTableShell className="mt-6">
                <table className="w-full text-sm">
                  <thead className="border-b border-outline-variant bg-surface-container-low">
                    <tr>
                      {columns.map((col) => (
                        <th key={col} className="px-4 py-3 text-start font-medium capitalize text-on-surface-variant">
                          {heading(col)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant">
                    {visible.map((row, i) => (
                      <tr key={`row-${i}`} className="hover:bg-surface-container-low">
                        {columns.map((column, j) => (
                          <td key={`cell-${i}-${j}`} className="px-4 py-3 text-on-surface">
                            {display(row[column])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CRMTableShell></>
            ) : (
              <CRMEmptyState icon={BarChart3} title="No data in this report yet" />
            )}
          </div>
        )}
    </CRMModuleShell>
  );
}
