'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';


import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useMemo, useState } from 'react';
import { DollarSign, Percent, Target } from 'lucide-react';
import {
  useAttributionSummary,
  useCampaignAttribution,
} from '@/hooks/use-marketing';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMTableShell,
} from '@/components/ui/crm';

export default function AttributionPage() {
  return <ModuleGate path="/campaigns/attribution"><AttributionPageContent /></ModuleGate>;
}

function AttributionPageContent() {
  const { tr, explain, locale } = useMarketingCopy();
  const money = (value: number, currency: string) =>
    currency === 'MIXED' ? tr('Multiple currencies') : new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value);

  const summary = useAttributionSummary();
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useCampaignAttribution(selected);
  const rows = useMemo(() => summary.data ?? [], [summary.data]);
  const totals = useMemo(
    () => ({
      revenue: rows.reduce((sum, r) => sum + r.revenue, 0),
      deals: rows.reduce((sum, r) => sum + r.deals, 0),
      earning: rows.filter((r) => r.deals > 0).length,
    }),
    [rows]
  );
  const currency = new Set(rows.filter(row => row.deals > 0).map(row => row.currency)).size > 1 ? 'MIXED' : rows.find(row => row.deals > 0)?.currency ?? 'USD';

  if (accessDenied(summary.error)) return <PermissionDenied />;
  return (
    <div className="space-y-6">
      <CRMPageHeader
        icon={Target}
        eyebrow={tr('Marketing')}
        title={tr('Attribution')}
        description={tr('Verified won deals are credited to the last eligible campaign click. Manual credits are disabled.')}
      />

      <CRMMetricGrid>
        <CRMMetricCard icon={DollarSign} label={tr('Revenue credited')} value={money(totals.revenue, currency)} />
        <CRMMetricCard icon={Target} label={tr('Deals credited')} value={totals.deals} />
        <CRMMetricCard
          icon={Percent}
          label={tr('Campaigns earning')}
          value={rows.length === 0 ? 0 : Math.round((totals.earning / rows.length) * 100)}
          note={tr('percent of campaigns with at least one deal')}
        />
      </CRMMetricGrid>

      <CRMCard title={tr('Campaigns by revenue')} description={tr('Select a campaign to see the deals behind its number.')}>
        {summary.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
        {summary.error && <CRMErrorState description={explain(summary.error)} />}
        {summary.data && rows.length === 0 && (
          <CRMEmptyState icon={Target} title={tr('No campaigns yet')} description={tr('Credit is automatic after a verified deal win following a campaign click.')} />
        )}
        {rows.length > 0 && (
          <CRMTableShell>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-start text-xs uppercase text-slate-500">
                  <th className="py-2">{tr('Campaign')}</th>
                  <th className="py-2">{tr('Deals')}</th>
                  <th className="py-2">{tr('Revenue')}</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.campaignId} className="border-t border-slate-100">
                    <td className="py-2">{row.campaignName}</td>
                    <td className="py-2">{row.deals}</td>
                    <td className="py-2 font-medium">{money(row.revenue, row.currency)}</td>
                    <td className="py-2 text-end">
                      <button className="underline text-xs" onClick={() => setSelected(row.campaignId)}>
                        {tr('Details')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CRMTableShell>
        )}
      </CRMCard>

      <div>
        <CRMCard title={tr('Campaign detail')} description={detail.data ? detail.data.campaignName : tr('Pick a campaign')}>
          {detail.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
          {accessDenied(detail.error) ? <PermissionDenied /> : detail.error && <CRMErrorState description={explain(detail.error)} />}
          {detail.data && (
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs text-slate-500">{tr('Revenue')}</p>
                  <p className="text-lg font-semibold">{money(detail.data.revenue, detail.data.currency)}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">{tr('Average deal')}</p>
                  <p className="text-lg font-semibold">{money(detail.data.averageDeal, detail.data.currency)}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">{tr('Members')}</p>
                  <p className="text-lg font-semibold">{detail.data.members}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">{tr('Conversion')}</p>
                  <p className="text-lg font-semibold">{detail.data.conversionRate}%</p>
                </div>
              </div>
              <div>
                <p className="text-xs uppercase text-slate-500">{tr('Deals behind the number')}</p>
                <ul className="mt-1 space-y-1">
                  {detail.data.attributedDeals.map((deal) => (
                    <li key={deal.dealId} className="flex justify-between border-t border-slate-100 py-1">
                      <span className="font-mono text-xs">{deal.dealId}</span>
                      <span>{money(deal.amount, deal.currency)}</span>
                    </li>
                  ))}
                  {detail.data.attributedDeals.length === 0 && (
                    <li className="text-slate-500">{tr('No deals credited to this campaign yet.')}</li>
                  )}
                </ul>
              </div>
            </div>
          )}
        </CRMCard>
      </div>
    </div>
  );
}
