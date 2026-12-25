'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import { Avatar } from '@/components/ui/avatar';
import { useAuthStore } from '@/stores/auth.store';
import { useOrgChart, type OrgChartNode } from '@/hooks/use-org';

function OrgNode({ node, depth }: { node: OrgChartNode; depth: number }) {
  const reports = node.directReports ?? [];
  const hasReports = reports.length > 0;
  const [open, setOpen] = useState(depth < 2);

  return (
    <div>
      <div
        className="flex items-center gap-3 rounded-lg border border-outline-variant bg-surface px-3 py-2.5 shadow-sm"
        style={{ marginInlineStart: depth * 24 }}
      >
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className={`text-on-surface-variant hover:text-on-surface ${hasReports ? '' : 'invisible'}`}
          aria-label={open ? 'Collapse reports' : 'Expand reports'}
        >
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
        <Avatar name={node.name || 'User'} src={node.avatarUrl ?? undefined} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-on-surface">{node.name || 'Unnamed'}</div>
          <div className="truncate text-xs text-on-surface-variant">
            {node.jobTitle || 'No title'}
            {node.department ? ` · ${node.department}` : ''}
            {node.level ? ` · ${node.level}` : ''}
          </div>
        </div>
        {hasReports ? (
          <span className="rounded-full bg-surface-container-high px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
            {reports.length} report{reports.length === 1 ? '' : 's'}
          </span>
        ) : null}
      </div>
      {hasReports && open ? (
        <div className="mt-1.5 space-y-1.5 border-outline-variant">
          {reports.map((r) => (
            <OrgNode key={r.userId} node={r} depth={depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default function OrgChartPage() {
  const canView = useAuthStore(s => s.hasPermission('users:read:all') ||
    (s.hasPermission('reports:read:team') && s.hasPermission('deals:read:team')));

  if (!canView) {
    return (
      <div className="p-6">
        <div className="rounded-lg border border-warning/30 bg-warning-container px-4 py-3 text-sm text-on-warning-container">
          The organization chart requires directory access or access to team reports and deals.
        </div>
      </div>
    );
  }

  return <VisibleOrgChart />;
}

function VisibleOrgChart() {
  const { data, isLoading, isError } = useOrgChart();
  const roots = data?.nodes ?? [];

  return (
    <div className="max-w-4xl p-6">
      <div className="mb-6 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary-container text-[#4f46e5]">
          <Users className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-xl font-semibold text-on-surface">Org Chart</h1>
          <p className="mt-0.5 text-sm text-on-surface-variant">Reporting hierarchy across your organization.</p>
        </div>
      </div>

      {data?.meta?.truncated ? (
        <div className="mb-4 rounded-lg border border-warning/30 bg-warning-container px-4 py-3 text-sm text-on-warning-container">
          This chart is truncated — some deeper reporting lines are not shown.
        </div>
      ) : null}

      {isError ? (
        <div className="rounded-lg border border-error/30 bg-error-container px-4 py-3 text-sm text-on-error-container">
          Could not load the organization chart. Try again shortly.
        </div>
      ) : isLoading ? (
        <div className="rounded-xl border border-outline-variant bg-surface p-8 text-center text-sm text-on-surface-variant">
          Loading org chart…
        </div>
      ) : roots.length === 0 ? (
        <div className="rounded-xl border border-dashed border-outline-variant bg-surface p-8 text-center text-sm text-on-surface-variant">
          No reporting structure yet. Assign managers to users to build the org chart.
        </div>
      ) : (
        <div className="space-y-1.5">
          {roots.map((n) => (
            <OrgNode key={n.userId} node={n} depth={0} />
          ))}
        </div>
      )}
    </div>
  );
}
