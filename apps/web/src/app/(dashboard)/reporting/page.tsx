'use client';

import { useAuthStore } from '@/stores/auth.store';
import { useEffect, useState } from 'react';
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
  const [reports, setReports] = useState<ReportData[]>([]);
  const [activeReport, setActiveReport] = useState<ReportData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);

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
        if (list.length > 0) setActiveReport(list[0]);
        setLoading(false);
      })
      .catch((error: Error) => {
        if(ctrl.signal.aborted)return;
        setLoadError(error.message);
        setLoading(false);
      });
    return ()=>ctrl.abort();
  }, [token,attempt]);

  if (loadError) return <p className="p-6" role="alert">{loadError} <button className="underline" onClick={()=>retry(n=>n+1)}>Retry</button></p>;

  const handleSelectReport = async (report: ReportData) => {
    // Show the list row immediately so the panel reflects the click even if the
    // run below is slow or fails — previously a failed drill-in left the
    // previous report on screen with no indication anything had happened.
    setRunError('');
    setActiveReport(report);
    try {
      const res = await fetch(`/api/reporting/reports/${encodeURIComponent(report.id)}`,{cache:'no-store',headers:token?{Authorization:'Bearer '+token}:{}});
      if (!res.ok) throw new Error();
      const full = await res.json();
      // Unwrap the envelope. Storing `full` put { success, data } into state, so
      // every field read (`activeReport.rows`, `.name`) was undefined and the
      // table always fell through to its "no data" branch.
      if (!full?.data) throw new Error();
      setActiveReport(previous=>previous?.id===report.id?full.data:previous);
    } catch {
      setRunError('Could not run the selected report. Select it again to retry.');
    }
  };

  return (
    <CRMModuleShell
      sidebar={
      <CRMSidePanel title="Reports">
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
            {activeReport.data && activeReport.data.length > 0 ? (
              <CRMTableShell className="mt-6">
                <table className="w-full text-sm">
                  <thead className="border-b border-outline-variant bg-surface-container-low">
                    <tr>
                      {Object.keys(activeReport.data[0]).map((col) => (
                        <th key={col} className="px-4 py-3 text-start font-medium capitalize text-on-surface-variant">
                          {col.replace(/_/g, ' ')}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant">
                    {activeReport.data.map((row, i) => (
                      <tr key={`row-${i}`} className="hover:bg-surface-container-low">
                        {Object.values(row).map((val, j) => (
                          <td key={`cell-${i}-${j}`} className="px-4 py-3 text-on-surface">
                            {val === null || val === undefined ? '—' : String(val)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CRMTableShell>
            ) : (
              <CRMEmptyState icon={BarChart3} title="No data in this report yet" />
            )}
          </div>
        )}
    </CRMModuleShell>
  );
}
