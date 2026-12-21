'use client';

import { useMemo, useState } from 'react';
import { DollarSign, Percent, Target } from 'lucide-react';
import {
  useAttributionSummary,
  useCampaignAttribution,
  useRecordAttribution,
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

const money = (value: number, currency: string) =>
  currency === 'MIXED' ? 'Multiple currencies' : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);

export default function AttributionPage() {
  const summary = useAttributionSummary();
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useCampaignAttribution(selected);
  const record = useRecordAttribution();

  const [campaignId, setCampaignId] = useState('');
  const [dealId, setDealId] = useState('');
  const [amount, setAmount] = useState('');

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

  return (
    <div className="space-y-6">
      <CRMPageHeader
        icon={Target}
        eyebrow="Marketing"
        title="Attribution"
        description="The revenue each campaign is credited with, from deals won by people it reached."
      />

      <CRMMetricGrid>
        <CRMMetricCard icon={DollarSign} label="Revenue credited" value={money(totals.revenue, currency)} />
        <CRMMetricCard icon={Target} label="Deals credited" value={totals.deals} />
        <CRMMetricCard
          icon={Percent}
          label="Campaigns earning"
          value={rows.length === 0 ? 0 : Math.round((totals.earning / rows.length) * 100)}
          note="percent of campaigns with at least one deal"
        />
      </CRMMetricGrid>

      <CRMCard title="Campaigns by revenue" description="Select a campaign to see the deals behind its number.">
        {summary.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
        {summary.error && <CRMErrorState description={(summary.error as Error).message} />}
        {summary.data && rows.length === 0 && (
          <CRMEmptyState icon={Target} title="No campaigns yet" description="Create a campaign and credit a won deal to it." />
        )}
        {rows.length > 0 && (
          <CRMTableShell>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-slate-500">
                  <th className="py-2">Campaign</th>
                  <th className="py-2">Deals</th>
                  <th className="py-2">Revenue</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.campaignId} className="border-t border-slate-100">
                    <td className="py-2">{row.campaignName}</td>
                    <td className="py-2">{row.deals}</td>
                    <td className="py-2 font-medium">{money(row.revenue, row.currency)}</td>
                    <td className="py-2 text-right">
                      <button className="underline text-xs" onClick={() => setSelected(row.campaignId)}>
                        Details
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CRMTableShell>
        )}
      </CRMCard>

      <div className="grid gap-6 lg:grid-cols-2">
        <CRMCard title="Credit a won deal" description="For backfill or a manual correction.">
          <div className="space-y-3">
            <input
              className="w-full rounded-md border border-slate-200 px-3 py-2 text-sm font-mono text-xs"
              placeholder="campaign id"
              value={campaignId}
              onChange={(e) => setCampaignId(e.target.value)}
            />
            <input
              className="w-full rounded-md border border-slate-200 px-3 py-2 text-sm font-mono text-xs"
              placeholder="deal id"
              value={dealId}
              onChange={(e) => setDealId(e.target.value)}
            />
            <input
              className="w-full rounded-md border border-slate-200 px-3 py-2 text-sm"
              placeholder="amount"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <button
              className="rounded-md bg-slate-900 px-3 py-2 text-sm text-white disabled:opacity-50"
              disabled={!campaignId.trim() || !dealId.trim() || !amount.trim() || record.isPending}
              onClick={() =>
                record.mutate(
                  {
                    campaignId: campaignId.trim(),
                    dealId: dealId.trim(),
                    amount: Number(amount),
                  },
                  { onSuccess: () => { setDealId(''); setAmount(''); } }
                )
              }
            >
              Credit deal
            </button>
            {record.error && <p className="text-sm text-red-600">{record.error.message}</p>}
          </div>
        </CRMCard>

        <CRMCard title="Campaign detail" description={detail.data ? detail.data.campaignName : 'Pick a campaign'}>
          {detail.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
          {detail.error && <CRMErrorState description={(detail.error as Error).message} />}
          {detail.data && (
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs text-slate-500">Revenue</p>
                  <p className="text-lg font-semibold">{money(detail.data.revenue, detail.data.currency)}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Average deal</p>
                  <p className="text-lg font-semibold">{money(detail.data.averageDeal, detail.data.currency)}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Members</p>
                  <p className="text-lg font-semibold">{detail.data.members}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Conversion</p>
                  <p className="text-lg font-semibold">{detail.data.conversionRate}%</p>
                </div>
              </div>
              <div>
                <p className="text-xs uppercase text-slate-500">Deals behind the number</p>
                <ul className="mt-1 space-y-1">
                  {detail.data.attributedDeals.map((deal) => (
                    <li key={deal.dealId} className="flex justify-between border-t border-slate-100 py-1">
                      <span className="font-mono text-xs">{deal.dealId}</span>
                      <span>{money(deal.amount, deal.currency)}</span>
                    </li>
                  ))}
                  {detail.data.attributedDeals.length === 0 && (
                    <li className="text-slate-500">No deals credited to this campaign yet.</li>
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
