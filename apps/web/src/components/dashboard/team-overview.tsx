import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import Link from 'next/link';
import { useState } from 'react';
import { ArrowUpRight, ChevronRight } from 'lucide-react';
import type { Activity } from '@nexus/shared-types';
import { CompanyMark, OwnerMark } from '@/components/deals/record-marks';
import {
  amount as formatAmount, closeDay, closePeriods, closeWarning, companyName, compareDates, dateLabel, dealCount,
  inPeriod, pending, registerUrl, total, type Period, type SalesDeal, type StageMap,
} from './sales-model';

const palette = ['#c08042', '#4785c0', '#9271b6', '#268674', '#bd6173', '#64748b'];

interface TeamProps {
  openTotal?: number;
  records: SalesDeal[];
  activities: Activity[];
  stages: StageMap;
  owners: Map<string, string>;
  currency: string;
  today: string;
  workingDays?: number[];
}

export function TeamOverview({ workingDays, openTotal, records, activities, stages, owners, currency, today }: TeamProps) {
  const uiLabel = useWorkspaceLabel();
  const [owner, setOwner] = useState('');
  const [stage, setStage] = useState('');
  const [periodId, setPeriodId] = useState<Period['id'] | null>('week');
  const [count, setCount] = useState(false);
  const open = records.filter((d) => d.status === 'OPEN');
  const ownerIds = [...new Set(open.map((d) => d.ownerId))];
  const byOwner = open.filter((d) => !owner || d.ownerId === owner);
  const amount = records.some(deal => deal.amount == null) ? () => '—' : formatAmount;
  const byStage = byOwner.filter((d) => !stage || d.stageId === stage)
    .sort((a, b) => compareDates(closeDay(a), closeDay(b)));
  const periods = closePeriods(today);
  const selected = periods.find((p) => p.id === periodId);
  const focus = selected ? byStage.filter((d) => inPeriod(d, selected)) : byStage;
  const series = periods.map((period) => {
    const deals = byStage.filter((d) => inPeriod(d, period));
    return { period, deals, value: count ? deals.length : total(deals) };
  }).filter(({ period, deals }) => period.id !== 'missing' || deals.length || selected?.id === 'missing');
  const peak = Math.max(1, ...series.map((s) => s.value));
  const alerts = byStage.filter((d) => closeDay(d) && closeDay(d) <= periods[1]!.to!).slice(0, 3);
  const title = [stage && stages.get(stage)?.name, selected?.title].filter(Boolean).join(' · ') || 'All open deals';
  const groups = [...new Set(open.map((d) => d.stageId))]
    .sort((a, b) => (stages.get(a)?.order ?? 0) - (stages.get(b)?.order ?? 0))
    .map((id, i) => {
      const deals = byOwner.filter((d) => d.stageId === id);
      const name = stages.get(id)?.name || 'Unspecified';
      const value = total(deals);
      return {
        name, id, value, color: stages.get(id)?.color || palette[i % palette.length],
        props: {
          'aria-label': [name, dealCount(deals.length), currency + ' ' + amount(value)].join(' · '),
          'aria-pressed': id === stage,
          onClick: () => { setStage(stage === id ? '' : id); setPeriodId(null); },
        },
      };
    });
  const next = new Map<string, string>();
  activities.filter(pending).sort((a, b) => compareDates(a.dueDate, b.dueDate)).forEach((activity) => {
    if (activity.dealId && !next.has(activity.dealId)) next.set(activity.dealId, activity.subject);
  });

  return (
    <>
      <div className="snapshot">
        <div className="overview">
          <h2>{uiLabel("Open pipeline")}</h2>
          <Link className="gross" href={registerUrl(currency, owner)} aria-label={uiLabel("View open pipeline")}>
            <span>{currency}</span><strong>{amount(!owner && openTotal != null ? openTotal : total(byOwner))}</strong>
          </Link>
          <div className="overviewLine">
            <Link href={registerUrl(currency, owner)}>{byOwner.length} {uiLabel("open")} {byOwner.length === 1 ? 'deal' : 'deals'}</Link>
            <span>·</span>
            <select aria-label={uiLabel("Dashboard owner")} value={owner} onChange={(e) => {
              setOwner(e.target.value); setStage(''); setPeriodId(null);
            }}>
              <option value="">{uiLabel("All owners")}</option>
              {ownerIds.map((id) => <option key={id} value={id}>{owners.get(id)}</option>)}
            </select>
          </div>
        </div>
        <div className="segments">
          <div className="ln apart">
            <h2>{uiLabel("Pipeline by stage")}</h2>
            {stage && <button className="clearStage" onClick={() => setStage('')}>{uiLabel("Clear stage")}</button>}
          </div>
          {groups.length ? (
            <>
              <div className="ribbon" role="group" aria-label={uiLabel("Value by stage")}>
                {groups.filter((g) => g.value > 0).map((g) => (
                  <button key={g.id} {...g.props} className={stage && stage !== g.id ? 'piece ghost' : 'piece'}
                    style={{ backgroundColor: g.color, flexGrow: g.value }} />
                ))}
              </div>
              <div className="keyrow">
                {groups.map((g) => (
                  <button key={g.id} {...g.props}>
                    <span className="ln"><span className="swatch" style={{ backgroundColor: g.color }} />{g.name}</span>
                    <b>{amount(g.value)}</b>
                  </button>
                ))}
              </div>
            </>
          ) : <p className="quiet">{uiLabel("No open deals in this view.")}</p>}
        </div>
      </div>
      <div className="analysis">
        <section className="closeplot">
          <div className="ln apart">
            <h2>{uiLabel("Expected closes")}</h2>
            <div className="metricSwitch" role="group" aria-label={uiLabel("Chart measure")}>
              <button aria-pressed={!count} onClick={() => setCount(false)}>{uiLabel("Value")}</button>
              <button aria-pressed={count} onClick={() => setCount(true)}>{uiLabel("Count")}</button>
            </div>
          </div>
          <div className="barset" role="group" aria-label={uiLabel("Close period")}>
            {series.map(({ period, deals, value }) => (
              <button key={period.id} aria-pressed={selected === period}
                aria-label={[period.name, dealCount(deals.length), currency + ' ' + amount(total(deals))].join(' · ')}
                onClick={() => setPeriodId(selected === period ? null : period.id)}>
                <span className={period.id === 'overdue' ? 'bname late' : 'bname'}>
                  {uiLabel(period.name)}<small>{period.detail}</small>
                </span>
                <span className="track"><span style={{ width: (value * 100 / peak) + '%' }} /></span>
                <b>{amount(value)}</b>
              </button>
            ))}
          </div>
        </section>
        <section className="attention">
          <div className="ln apart"><h2>{uiLabel("Needs attention")}</h2><span className="small">{uiLabel("Cairo time")}</span></div>
          <div className="risks">
            {alerts.map((d) => (
              <Link key={d.id} className={closeDay(d) < today ? 'issue urgent' : 'issue'} href={'/deals/' + d.id}>
                <CompanyMark name={companyName(d)} size={28} />
                <span><b>{companyName(d)}</b><span className="small">
                  {closeWarning(closeDay(d), today, workingDays) || 'Closes ' + dateLabel(closeDay(d))} · {stages.get(d.stageId)?.name}
                </span></span>
                <ChevronRight size={15} />
              </Link>
            ))}
            {!alerts.length && <p className="quiet">{uiLabel("No overdue deals or closes due this week.")}</p>}
          </div>
        </section>
      </div>
      <section className="focusDeals">
        <div className="focusTitle ln">
          <h2>{uiLabel(title)}</h2>
          <span className="small" aria-live="polite">{dealCount(focus.length)} · {currency} {amount(total(focus))}</span>
          <Link className="showRows ln end" href={registerUrl(currency, owner, stage, selected)}>{uiLabel("Open in Deals")} <ArrowUpRight size={14} /></Link>
        </div>
        {focus.slice(0, 25).map((d) => (
          <Link className="closeItem" key={d.id} href={'/deals/' + d.id}>
            <span className="ln">
              <CompanyMark name={companyName(d)} size={28} />
              <span><b>{companyName(d)}</b><span className="small">{d.name !== companyName(d) ? d.name : d.code}</span></span>
            </span>
            <span className="tag ln"><span className="swatch" style={{ backgroundColor: groups.find((g) => g.id === d.stageId)?.color }} />{stages.get(d.stageId)?.name}</span>
            <b className="cost">{amount(total([d]))}</b>
            <span className={closeDay(d) && closeDay(d) < today ? 'late' : ''}>{dateLabel(closeDay(d))}</span>
            <span className="nextAction">{next.get(d.id) || d.nextStep || '—'}</span>
            <OwnerMark name={owners.get(d.ownerId) || 'Unassigned'} size={26} className="face" />
          </Link>
        ))}
        {focus.length > 25 && <Link className="block py-3 text-primary underline" href={registerUrl(currency, owner, stage, selected)}>{uiLabel("View all")} {focus.length} {uiLabel("deals")}</Link>}
        {!focus.length && <p className="quiet">{uiLabel("No deals match this selection.")} {selected && <button className="text-primary underline" onClick={() => setPeriodId(null)}>{uiLabel("Show all dates")}</button>}</p>}
      </section>
      <Performance records={records.filter((d) => !owner || d.ownerId === owner)} owners={owners} currency={currency} today={today} />
    </>
  );
}

function Performance({ records, owners, currency, today }: Omit<TeamProps, 'activities' | 'stages'>) {
  const uiLabel = useWorkspaceLabel();
  const amount = records.some(deal => deal.amount == null) ? () => '—' : formatAmount;
  const wins = records.filter((d) => d.status === 'WON').sort((a, b) => Number(b.amount) - Number(a.amount));
  const closed = wins.length + records.filter((d) => d.status === 'LOST').length;
  const month = new Date(today);
  month.setUTCDate(1);
  month.setUTCMonth(month.getUTCMonth() - 5);
  const revenue = Array.from({ length: 6 }, () => {
    const key = month.toISOString().slice(0, 7);
    const value = total(wins.filter((d) => d.actualCloseDate?.startsWith(key)));
    month.setUTCMonth(month.getUTCMonth() + 1);
    return { key, value };
  });
  const max = Math.max(1, ...revenue.map((m) => m.value));
  return (
    <details className="border-t border-outline-variant p-5">
      <summary className="cursor-pointer font-semibold">{uiLabel("Won deal value and top wins ·")} {currency} {amount(total(wins))}</summary>
      <p className="my-3 text-on-surface-variant">
        {closed ? Math.round(100 * wins.length / closed) + '% win rate on closed deals' : 'No closed deals'}
        {wins.length > 0 && ' · Average win ' + currency + ' ' + amount(total(wins) / wins.length)}
      </p>
      <h2>{uiLabel("Won deal value by close month")}</h2>
      {revenue.map((m) => (
        <div className="ln py-1" key={m.key}>
          <span>{m.key}</span>
          <div className="flex-1"><div className="h-2 rounded bg-primary" style={{ width: m.value / max * 100 + '%' }} /></div>
          <span>{amount(m.value)}</span>
        </div>
      ))}
      {wins.slice(0, 5).map((d) => (
        <Link key={d.id} href={'/deals/' + d.id} className="ln border-t border-outline-variant py-2">
          <b>{d.name}</b><span className="small">{owners.get(d.ownerId)}</span><span className="end">{amount(Number(d.amount))}</span>
        </Link>
      ))}
    </details>
  );
}
