'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { History, Search, ShieldAlert } from 'lucide-react';
import { apiClients } from '@/lib/api-client';

type SetupAuditEntry = {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  target: string;
  status: string;
  summary: string;
};

type PromotionAuditRaw = {
  id: string;
  sourceEnvironment: string;
  targetEnvironment: string;
  status: string;
  requestedBy: string;
  requestedAt: string;
  approvedBy?: string | null;
  appliedBy?: string | null;
  appliedAt?: string | null;
  revertedBy?: string | null;
  diff?: Array<{ objectType: string; objectKey: string; operation: string }>;
};

type Values = Record<string, unknown> & { objects?: Array<{label:string;status:string}> };
type Audit = {id:string;action:string;createdAt:string;resource:string;resourceId?:string;
  oldValue?: Values; newValue?: Values;user?:{firstName:string;lastName:string}};

function changes(row: Audit) {
  const before = row.oldValue ?? {};
  const after = row.newValue ?? {};
  const fields = ['person','managerName','jobTitle','roles','enabled','key','flags','rollout','scopes',
    'condition','requirement','accessLevel','sourceType','sourceValue','targetType','targetValue',
    'format','rows','defaultCurrency','businessHoursStart','businessHoursEnd','businessTimezone','dataRetentionDays',
    'fromEmail','identitySyncPending','status','name','firstName','lastName','description','permissions','code','label','apiName','symbol','decimalPlaces','isBase',
    'rate','taxType','isDefault','isActive','module','field','roleName','canRead','canEdit','apiKey','entityType','entityKey','locale','fieldType','required','position'];
  const display = (v: unknown) => Array.isArray(v) ? v.filter(i => typeof i === 'string').join(', ') :
    ['number','boolean','string'].includes(typeof v) ? String(v) : '';
  const summary = fields.flatMap(key => {
    const prev = display(before[key]);
    const next = display(after[key]);
    if (!prev && !next) return [];
    return [key + ': ' + (prev && next && prev !== next ? prev + ' → ' + next : next || prev)];
  });
  return summary.join(' · ') || row.resource;

}

function exportAudit(entries: SetupAuditEntry[]) {
  const cell = (v: string) => '"' + (/^\s*[=+@-]/.test(v) ? "'" : '') + v.replaceAll('"','""') + '"';
  const csv = ['Timestamp,Actor,Event,Target,Status,Changes', ...entries.map(row =>
    [row.timestamp,row.actor,row.action,row.target,row.status,row.summary].map(cell).join(',')
  )].join('\r\n');
  const href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = href;
  link.download = 'setup-audit.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export default function SetupAuditTrailPage() {
  const [page,setPage]=useState(1);
  const administration=useQuery({
    queryKey:['admin-history'],
    queryFn: async ({ signal }) => {
      const rows: Audit[] = [];
      let totalPages = 1;
      for (let current = 1; current <= totalPages; current++) {
        if (signal.aborted) throw new Error('History request cancelled');
        const response = await apiClients.auth.get<{data: Audit[]; totalPages:number}>('/audit-logs',{params:{page:current,limit:100,sortDir:'desc'}});
        if (current === 1) totalPages = response.totalPages;
        rows.push(...response.data);
      }
      return rows;
    },
  });
  const [search, setSearch] = useState('');

  const auditQuery = useQuery({
    queryKey: ['setup-audit-trail'],

    queryFn: async () => {
      const res = await fetch('/bff/metadata/promotions', {
        cache:'no-store',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? `Failed to load setup audit (${res.status})`);
      }
      const promos = (json.data ?? []) as PromotionAuditRaw[];
      return promos.map<SetupAuditEntry>((p) => ({
        id: p.id,
        timestamp: p.appliedAt ?? p.requestedAt,
        actor: p.revertedBy ?? p.appliedBy ?? p.approvedBy ?? p.requestedBy,
        action: `METADATA_PROMOTION_${p.status.toUpperCase()}`,
        target: `${p.sourceEnvironment} → ${p.targetEnvironment}`,
        status: p.status,
        summary:
          (p.diff ?? []).length > 0
            ? (p.diff ?? [])
                .map((d) => `${d.operation} ${d.objectType}:${d.objectKey}`)
                .join(', ')
            : 'Metadata promotion event',
      }));
    },
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const records:SetupAuditEntry[]=(administration.data??[]).map(row=>({
      id:row.id,timestamp:row.createdAt,actor:row.user?[row.user.firstName,row.user.lastName].join(' '):'System',
      action:row.action,target:row.resource,status:'Recorded',summary:row.resource === 'Guided setup'
        ? [row.resourceId, ...(row.newValue?.objects ?? []).map(item => item.label + ' (' + item.status + ')')].join(' · ')
        : changes(row),
    }));
    const rows = [...records,...(auditQuery.data??[])].sort((a,b)=>Date.parse(b.timestamp)-Date.parse(a.timestamp));
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.actor.toLowerCase().includes(q) ||
        r.action.toLowerCase().includes(q) ||
        r.target.toLowerCase().includes(q) ||
        r.summary.toLowerCase().includes(q)
    );
  }, [auditQuery.data, administration.data, search]);

  return (
    <div className="space-y-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <History className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold text-on-surface">Setup Audit Trail</h1>
          </div>
          <p className="mt-1 text-sm text-on-surface-variant">
            Review workspace administration, identity changes and configuration promotions.
          </p>
        </div>

        <div className="relative w-72">
          <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
          <label htmlFor="setup-audit-search" className="sr-only">
            Filter setup audit trail
          </label>
          <input
            id="setup-audit-search"
            value={search}
            onChange={(e) => {setSearch(e.target.value); setPage(1);}}
            placeholder="Filter by actor, object, or status..."
            className="w-full rounded-lg border border-outline-variant bg-surface py-2 ps-9 pe-3 text-sm text-on-surface"
          />
        </div>
      </header>

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        {administration.isError && <p role="alert">Administration history unavailable. Check audit access.</p>}
        <div className="flex gap-3">
          <button disabled={page===1} onClick={()=>setPage(page-1)}>Previous</button>
          <span>Administration history · page {page}</span>
          <button disabled={page*50>=filtered.length} onClick={()=>setPage(page+1)}>Next</button>
          <button className="ms-auto text-primary disabled:opacity-50" disabled={!filtered.length || administration.isLoading || auditQuery.isLoading} onClick={() => exportAudit(filtered)}>Export CSV</button>
        </div>
        {auditQuery.isError && !administration.data ? (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm text-on-error-container">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            {auditQuery.error instanceof Error ? auditQuery.error.message : 'Unable to load setup audit trail'}
          </div>
        ) : auditQuery.isLoading || administration.isLoading ? (
          <p className="text-sm text-on-surface-variant">Loading setup audit trail...</p>
        ) : filtered.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No setup audit events match your filter.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-outline-variant text-xs uppercase text-on-surface-variant">
                <tr>
                  <th className="py-2 pr-4">Timestamp</th>
                  <th className="py-2 pr-4">Actor</th>
                  <th className="py-2 pr-4">Event</th>
                  <th className="py-2 pr-4">Target</th>
                  <th className="py-2">Changes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/50">
                {filtered.slice((page-1)*50,page*50).map((row) => (
                  <tr key={row.id}>
                    <td className="py-2.5 pr-4 whitespace-nowrap text-xs text-on-surface-variant">
                      {new Date(row.timestamp).toLocaleString()}
                    </td>
                    <td className="py-2.5 pr-4 font-medium text-on-surface">{row.actor}</td>
                    <td className="py-2.5 pr-4 font-mono text-xs">{row.action}</td>
                    <td className="py-2.5 pr-4 text-xs text-on-surface-variant">{row.target}</td>
                    <td className="py-2.5 text-xs text-on-surface">{row.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
