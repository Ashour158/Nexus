'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { CampaignExpenses, ReturnRates } from './campaign-expenses';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';


import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useState } from 'react';
import { DollarSign, Percent, Target } from 'lucide-react';
import {
  useAttributionSummary,
  useCampaignAttribution,
  type AttributionModel,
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
  const money = (value: number | null, currency: string) =>
    value === null || currency === 'MIXED' ? tr('Multiple currencies') : new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value);
  const amounts = (values: Record<string, string>) =>
    Object.entries(values).map(([code, value]) => code + ' ' + value).join(' · ') || '—';

  const [model, setModel] = useState<AttributionModel>('last');
  const summary = useAttributionSummary(model);
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useCampaignAttribution(selected, model);
  const rows = summary.error ? [] : summary.data?.rows ?? [];
  const totals = summary.error ? undefined : summary.data?.portfolio;
  const bridge = summary.error ? undefined : summary.data?.reconciliation;
  const earning = rows.filter(row => row.deals > 0).length;
  const ar = locale === 'ar';

  if (accessDenied(summary.error)) return <PermissionDenied />;
  return (
    <div className="space-y-6">
      <CRMPageHeader
        icon={Target}
        eyebrow={tr('Marketing')}
        title={tr('Attribution')}
        description={model === 'last' ? tr('Verified won deals are credited to the last eligible campaign click. Manual credits are disabled.')
          : model === 'first' ? (ar ? 'تنسب قيمة الصفقة لأول نقرة مؤهلة.' : 'The first eligible click earns the full amount.')
          : (ar ? 'تقسم القيمة بالتساوي بين الحملات المؤهلة لكل صفقة.' : 'Split each win equally among distinct eligible campaigns. Earlier campaigns receive any remaining minor units.')}
      />

      <label className="flex items-center gap-3 text-sm font-medium">
        {ar ? 'نموذج الإسناد' : 'Attribution model'}
        <select className="rounded-md border bg-surface p-2" value={model} onChange={e => setModel(e.target.value as AttributionModel)}>
          <option value="last">{ar ? 'آخر نقرة' : 'Last click'}</option>
          <option value="first">{ar ? 'أول نقرة' : 'First click'}</option>
          <option value="linear">{ar ? 'توزيع متساوٍ' : 'Equal split'}</option>
        </select>
      </label>
      {!!totals?.excluded && <p role="status" className="text-sm">
        {ar ? 'صفقات مستبعدة لنقص بيانات الإسناد أو النقرات أو المبالغ' : 'Wins excluded due to missing credit evidence, click history or pricing'} · {totals.excluded}
      </p>}
      {bridge && totals && <details className="text-sm">
        <summary className="cursor-pointer font-medium">{ar ? 'مطابقة إيرادات الصفقات' : 'Reconcile won revenue'}</summary>
        <dl className="my-3 grid gap-2 sm:grid-cols-2 tabular-nums">
          <dt>{ar ? 'الصفقات المؤكدة' : 'Verified wins'}</dt><dd>{bridge.verifiedWins}</dd>
          <dt>{ar ? 'بدون سعر موثوق' : 'Wins without verified pricing'}</dt><dd>{bridge.unpricedWins}</dd>
          <dt>{ar ? 'إجمالي المبالغ الموثقة' : 'Total priced wins'}</dt><dd><bdi>{amounts(bridge.source)}</bdi></dd>
          <dt>{ar ? 'منسوب للحملات الظاهرة' : 'Credited to listed campaigns'}</dt><dd><bdi>{amounts(totals.byCurrency)}</bdi></dd>
          <dt>{ar ? 'خارج الحملات الظاهرة' : 'Credits outside this list'}</dt><dd><bdi>{amounts(bridge.outsidePortfolio)}</bdi></dd>
          <dt>{ar ? 'مبالغ لم توزع' : 'Unallocated revenue'}</dt><dd><bdi>{amounts(bridge.unallocated)}</bdi></dd>
        </dl>
      </details>}
      {totals && <CRMMetricGrid>
        <CRMMetricCard icon={DollarSign} label={tr('Revenue credited')} value={amounts(totals.byCurrency)} />
        <CRMMetricCard icon={Target} label={tr('Deals credited')} value={totals.deals} />
        <CRMMetricCard
          icon={Percent}
          label={tr('Campaigns earning')}
          value={rows.length === 0 ? 0 : Math.round((earning / rows.length) * 100)}
          note={tr('percent of campaigns with at least one deal')}
        />
      </CRMMetricGrid>}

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
                  <th className="py-2">{ar ? 'المصروفات' : 'Actual spend'}</th>
                  <th className="py-2">{ar ? 'العائد' : 'ROI'}</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.campaignId} className="border-t border-slate-100">
                    <td className="py-2">{row.campaignName}</td>
                    <td className="py-2">{row.deals}</td>
                    <td className="py-2 font-medium">{amounts(row.byCurrency)}</td>
                    <td className="py-2">{row.returns?.map(item => item.currency + ' ' + item.cost).join(' · ') || '—'}</td>
                    <td className="py-2"><ReturnRates rows={row.returns ?? []} /></td>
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
        <CRMCard title={tr('Campaign detail')} description={!summary.error && !detail.error && detail.data ? detail.data.campaignName : tr('Pick a campaign')}>
          {detail.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
          {accessDenied(detail.error) ? <PermissionDenied /> : detail.error && <CRMErrorState description={explain(detail.error)} />}
          {!summary.error && !detail.error && detail.data && (
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs text-slate-500">{tr('Revenue')}</p>
                  <p className="text-lg font-semibold">{amounts(detail.data.byCurrency)}</p>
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
                  <p className="text-xs text-slate-500">{ar ? 'تحويل الأعضاء بآخر نقرة' : 'Member conversion by last click'}</p>
                  <p className="text-lg font-semibold">{detail.data.conversionRate}%</p>
                </div>
              </div>
              {detail.data.expenses && <CampaignExpenses key={detail.data.campaignId} data={detail.data} />}
              <div>
                <p className="text-xs uppercase text-slate-500">{tr('Deals behind the number')}</p>
                {detail.data.deals > detail.data.attributedDeals.length && <p className="text-xs">
                  {ar ? 'أحدث الصفقات المعروضة' : 'Most recent credits shown'} · {detail.data.attributedDeals.length} / {detail.data.deals}
                </p>}
                <ul className="mt-1 space-y-1">
                  {detail.data.attributedDeals.map((deal) => (
                    <li key={deal.dealId} className="flex justify-between border-t border-slate-100 py-1">
                      <span className="font-mono text-xs">{deal.dealId}</span>
                      <bdi>{deal.currency} {deal.amountExact ?? deal.amount}</bdi>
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
