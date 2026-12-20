'use client';

import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { CRMCard, CRMTableShell } from '@/components/ui/crm';

interface ForecastMetrics {
  quotaCurrency?: string;
  commit: string | null;
  bestCase: string | null;
  pipeline: string | null;
  weighted: string | null;
  quota: string | null;
  actual: string | null;
  attainmentPct: string | null;
  gapToQuota: string | null;
}

interface HierarchyNode {
  userId: string;
  name: string;
  jobTitle: string | null;
  own: ForecastMetrics;
  rolledUp: ForecastMetrics;
  directReports?: HierarchyNode[];
}

function fmtMoney(val: string | number | null, currency: string): string {
  if (!currency || val == null) return 'Unavailable';
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(n);
}

function HierarchyRow({
  node,
  depth,
  currency,
}: {
  node: HierarchyNode;
  depth: number;
  currency: string;
}) {
  const children = node.directReports ?? [];
  const [expanded, setExpanded] = useState(depth < 1);
  const attainment = Number(node.rolledUp?.attainmentPct ?? NaN);

  return (
    <>
      <tr className="border-t border-outline-variant">
        <td className="px-4 py-2.5" style={{ paddingInlineStart: `${16 + depth * 20}px` }}>
          <div className="flex items-center gap-1.5">
            {children.length > 0 ? (
              <button
                type="button"
                aria-label={expanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
                onClick={() => setExpanded((e) => !e)}
                className="rounded p-0.5 text-on-surface-variant hover:bg-surface-container-high"
              >
                {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              </button>
            ) : (
              <span className="inline-block w-5" />
            )}
            <div>
              <p className="font-medium text-on-surface">{node.name}</p>
              {node.jobTitle ? (
                <p className="text-xs text-on-surface-variant">{node.jobTitle}</p>
              ) : null}
            </div>
          </div>
        </td>
        <td className="px-4 py-2.5 text-end text-sm">{fmtMoney(node.rolledUp.commit, currency)}</td>
        <td className="px-4 py-2.5 text-end text-sm">{fmtMoney(node.rolledUp.bestCase, currency)}</td>
        <td className="px-4 py-2.5 text-end text-sm">{fmtMoney(node.rolledUp.weighted, currency)}</td>
        <td className="px-4 py-2.5 text-end text-sm">{fmtMoney(node.rolledUp.quota, node.rolledUp.quotaCurrency ?? currency)}</td>
        <td className="px-4 py-2.5 text-end text-sm">{fmtMoney(node.rolledUp.actual, currency)}</td>
        <td
          className={`px-4 py-2.5 text-end text-sm font-semibold ${
            attainment >= 100 ? 'text-success' : attainment >= 70 ? 'text-warning' : 'text-error'
          }`}
        >
          {Number.isFinite(attainment) ? `${attainment.toFixed(1)}%` : '—'}
        </td>
      </tr>
      {expanded &&
        children.map((child) => (
          <HierarchyRow key={child.userId} node={child} depth={depth + 1} currency={currency} />
        ))}
    </>
  );
}

export function ForecastHierarchySection({
  period,
  revision,
}: {
  period: string;
  revision: number;
}) {
  const tenantId = useAuthStore((s) => s.tenantId);
  const [currency, setCurrency] = useState('');
  const [notice, setNotice] = useState('');
  const [roots, setRoots] = useState<HierarchyNode[]>([]);
  const [degradedReasons, setDegradedReasons] = useState<string[]>([]);

  useEffect(() => {
    setRoots([]);
    setNotice('Loading reporting hierarchy…');
    let active = true;
    fetch(`/api/planning/forecasts/hierarchy?period=${encodeURIComponent(period)}`, {
      headers: tenantId ? { 'x-tenant-id': tenantId } : {},
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!active) return;
        if (!json) throw new Error('Unavailable');
        const payload = json?.data ?? json;
        if (!Array.isArray(payload?.tree)) throw new Error('Missing tree');
        setCurrency(payload.baseCurrency || '');
        setNotice(payload.tree.length ? '' : 'No forecast records for this period.');
        setRoots(payload.tree);
        setDegradedReasons(Array.isArray(payload?.degradedReasons) ? payload.degradedReasons : []);
      })
      .catch(() => {
        if (active) setNotice('Reporting hierarchy unavailable.');
      });
    return () => {
      active = false;
    };
  }, [period, tenantId, revision]);

  if (roots.length === 0) return <p role="status" className="mt-4 text-sm">{notice}</p>;

  return (
    <CRMCard
      className="mt-8"
      title="Org-Hierarchy Forecast Roll-up"
      description="Expandable VP → Manager → Rep subtree roll-ups combining own pipeline and direct reports."
    >
      {degradedReasons.length > 0 ? (
        <p className="mb-3 rounded-lg bg-warning-container px-3 py-2 text-xs text-warning">
          Partial data notice: {degradedReasons.join('; ')}
        </p>
      ) : null}
      <CRMTableShell>
        <table className="min-w-full text-sm">
          <thead className="bg-surface-container-low text-xs uppercase tracking-wide text-on-surface-variant">
            <tr>
              <th className="px-4 py-2.5 text-start">
                <span className="inline-flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5" />
                  Leader / Rep
                </span>
              </th>
              <th className="px-4 py-2.5 text-end">Rolled Commit</th>
              <th className="px-4 py-2.5 text-end">Best Case</th>
              <th className="px-4 py-2.5 text-end">Weighted</th>
              <th className="px-4 py-2.5 text-end">Quota</th>
              <th className="px-4 py-2.5 text-end">Actual Won</th>
              <th className="px-4 py-2.5 text-end">Attainment</th>
            </tr>
          </thead>
          <tbody>
            {roots.map((root) => (
              <HierarchyRow key={root.userId} node={root} depth={0} currency={currency} />
            ))}
          </tbody>
        </table>
      </CRMTableShell>
    </CRMCard>
  );
}
