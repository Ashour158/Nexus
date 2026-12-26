'use client';

import { useContext, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useAuthStore } from '@/stores/auth.store';
import { backtest, movement, type InspectedDeal } from './movement';
import { bridge, explain } from './book';
import { DealFollowUp } from '@/components/dashboard/deal-follow-up';

export function PipelineInspection({ tenant, user }: { tenant: string; user: string }) {
  const [open, setOpen] = useState(false);
  const [weeks, setWeeks] = useState('1');
  const [mine, setMine] = useState(false);
  const [currency, setCurrency] = useState('');
  const [filter, setFilter] = useState('all');
  const [shown, setShown] = useState(10);
  const permissions = useAuthStore(s => s.permissions);
  const ar = useContext(NavigationLocale) === 'ar';
  const t = (en: string, arabic: string) => ar ? arabic : en;
  const query = useQuery<InspectedDeal[]>({
    queryKey: ['deals', 'inspection', tenant, user, permissions, weeks],
    enabled: open,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/deals?view=salesSnapshot&projection=inspection&weeks=' + weeks,
        { headers: { 'x-tenant-id': tenant }, signal, cache: 'no-store' });
      if (!response.ok) throw Error('inspection');
      const page = (await response.json()).data;
      if (!Array.isArray(page?.data) || page.total !== page.data.length ||
          page.data.some((row: InspectedDeal) => !('baseline' in row))) throw Error('inspection');
      return page.data;
    },
  });
  const rows = (query.data ?? []).filter(row => !mine || row.ownerId === user);
  const codes = Array.from(new Set(rows.flatMap(row => [row.currency, row.baseline?.currency]
    .filter((value): value is string => !!value)))).sort();
  const code = codes.includes(currency) ? currency : codes[0] ?? '';
  const today = new Date().toISOString().slice(0, 10);
  const totals = backtest(rows, code, today);
  const selected = rows.filter(row => (row.currency ?? '') === code || row.baseline?.currency === code);
  const book = bridge(selected, code);
  const items = selected.map((row,index) => ({
    row, ...movement(row, today), kind: book.kinds[index], impact: book.impacts[index], reasons: explain(row, today),
  }));
  const amount = (mills: bigint) => {
    const digits = (mills < 0n ? -mills : mills).toString().padStart(4,'0');
    return (mills < 0n ? '−' : '') + BigInt(digits.slice(0,-3)).toLocaleString('en') + '.' + digits.slice(-3);
  };
  const categories = {
    created: t('Created after comparison week','أُنشئت بعد أسبوع المقارنة'),
    increase: t('Value increased','ارتفاع القيمة'), decrease: t('Value reduced','انخفاض القيمة'),
    won: t('Won','فوز'), lost: t('Lost','خسارة'), reopened: t('Reopened','أعيد فتحها'),
    transfer: t('Owner changed','تغيّر المسؤول'), unknown: t('Not comparable','غير قابلة للمقارنة'),
    flat: t('Unchanged value','قيمة ثابتة'), closed: t('Still closed','ما زالت مغلقة'),
  };
  const labels: Record<string,string> = {
    stalled: t('30+ days in stage · Review blockers','٣٠ يوماً في المرحلة أو أكثر · راجع العوائق'),
    reduced: t('Lower value · Confirm scope','انخفضت القيمة · راجع النطاق'),
    overdue: t('Reconfirm the overdue date', 'أكد تاريخ الإغلاق المتأخر'),
    slipped: t('Check what delayed the buyer', 'راجع سبب تأخر العميل'),
    undated: t('Agree a close date', 'حدد موعد الإغلاق'),
    soon: t('Confirm the next step this week', 'أكد الخطوة التالية هذا الأسبوع'),
  };
  const groups = [
    [ 'all', t('All deals','كل الصفقات'), items ],
    [ 'bookings', t('Forecast sample','عينة التوقعات'), items.filter(i => totals.included.has(i.row.id)) ],
    [ 'action', t('Follow up','متابعة'), items.filter(i => i.reasons.length) ],
    [ 'slipped', t('Date pushed','تأجيل الإغلاق'), items.filter(i => i.pushed) ],
    [ 'changed', t('Stage changed','تغيرت المرحلة'), items.filter(i => i.changed) ],
    [ 'missing', t('Missing history','سجل مفقود'), items.filter(i => !i.row.baseline && i.kind !== 'created') ],
    ...Object.entries(categories).map(([key,label]) => [key,label,items.filter(i => i.kind === key)] as const)
      .filter(([key, , list]) => list.length || key === filter),
  ] as const;
  const matches = groups.find(([id]) => id === filter)?.[2] ?? items;
  const fmt = (n: number) => n.toLocaleString(ar ? 'ar' : 'en', { maximumFractionDigits: 3 });
  return <section className="mb-4 border-y border-outline-variant py-3 text-sm">
    <button type="button" className="font-semibold text-primary" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? '−' : '+'} {t('Inspect pipeline movement','تحليل حركة الصفقات')}</button>
    {open && <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center gap-4">
        <select aria-label={t('Compare with','مقارنة مع')} value={weeks} onChange={e => setWeeks(e.target.value)}>
          <option value="1">{t('Last week','الأسبوع السابق')}</option>
          <option value="4">{t('Four weeks ago','قبل أربعة أسابيع')}</option>
        </select>
        {!!codes.length && <select aria-label={t('Currency','العملة')} value={code} onChange={e => setCurrency(e.target.value)}>
          {codes.map(c => <option key={c}>{c}</option>)}</select>}
        <label><input type="checkbox" checked={mine} onChange={e => setMine(e.target.checked)} /> {t('My deals only','صفقاتي فقط')}</label>
        <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>{t('Refresh','تحديث')}</button>
      </div>
      {query.isError ? <p role="alert">{t('Could not load deal history. Try Refresh.','تعذر تحميل السجل. حاول التحديث.')}</p>
        : query.isPending || query.isFetching ? <p role="status">{t('Loading history…','جار تحميل السجل…')}</p> : <>
          <p>{t('All periods · Current access · Open at capture and due through yesterday (UTC)',
            'كل الفترات · الصلاحيات الحالية · مفتوحة وقت الرصد ومستحقة حتى أمس بالتوقيت العالمي')}</p>
          <p className="font-medium">{totals.count ? <>
            {code} · {t('Weighted estimate','التوقع المرجح')} <bdi>{amount(totals.predicted)}</bdi> · {t('Won','الفوز')} <bdi>{amount(totals.won)}</bdi>
            {' · '}{t('Variance','الفرق')} <bdi>{amount(totals.variance)}</bdi> ({totals.count})
          </> : t('No comparable bookings yet. Weekly captures start on Monday.','لا توجد بيانات للمقارنة بعد. يبدأ الأسبوع يوم الاثنين.')}
          {!!totals.excluded && <> · {t('Incomplete or currency changed','بيانات ناقصة أو عملة مختلفة')} {totals.excluded}</>}</p>
          {totals.meanError !== null && <p>
            {t('Mean absolute error per deal','متوسط الخطأ المطلق لكل صفقة')} <bdi>{code} {amount(totals.meanError)}</bdi>
            {' · '}{t('Expected win rate','نسبة الفوز المتوقعة')} {fmt(totals.expectedRate!)}%
            {' · '}{t('Actual to date','الفعلية حتى تاريخه')} {fmt(totals.actualRate!)}%
          </p>}
          <p>{t('Open pipeline · Same owner and currency at both dates. Transfers, new records and incomplete history are excluded.',
            'الصفقات المفتوحة لنفس المسؤول والعملة في التاريخين. تُستبعد التحويلات والسجلات الجديدة وغير المكتملة.')}</p>
          {book.kinds.some(k => !['transfer','unknown','closed','created'].includes(k)) &&
            <p className="font-semibold"><bdi dir="ltr">{code} {amount(book.opening)} → {amount(book.closing)}</bdi>
              {' · '}{t('Net change','صافي التغير')} <bdi dir="ltr">{amount(book.delta)}</bdi></p>}
          {code && <details>
            <summary className="cursor-pointer">{t('Visible open value','قيمة الصفقات المفتوحة الظاهرة')} <bdi>{code} {amount(book.visible.total)}</bdi>
              {book.visible.unreadable > 0 && <> · {t('Excluded – missing data','مستبعدة لنقص البيانات')} {book.visible.unreadable}</>}
            </summary>
            <p>{t('Comparable','قابلة للمقارنة')} <bdi>{amount(book.visible.comparable)}</bdi>
              {' · '}{t('New this week','جديدة هذا الأسبوع')} <bdi>{amount(book.visible.created)}</bdi>
              {' · '}{t('Changed owner','تغير المالك')} <bdi>{amount(book.visible.transfer)}</bdi>
              {' · '}{t('Insufficient history','سجل غير كافٍ')} <bdi>{amount(book.visible.unknown)}</bdi></p>
          </details>}
          <div className="flex flex-wrap gap-2">{groups.map(([id,title,list]) =>
            <button key={id} type="button" aria-pressed={filter===id} onClick={() => { setFilter(id); setShown(10); }}
              className="rounded border border-outline-variant px-2 py-1 aria-pressed:bg-primary aria-pressed:text-on-primary">
              {title} ({list.length})</button>)}</div>
          {!matches.length && <p>{t('No matching deals','لا توجد صفقات مطابقة')}</p>}
          {matches.slice(0,shown).map(({row,kind,impact,reasons}) => <div key={row.id} className="flex flex-wrap justify-between gap-2 border-t border-outline-variant pt-2">
            <Link className="font-medium text-primary underline" href={'/deals/' + encodeURIComponent(row.id)}>{row.name || t('Open deal','فتح الصفقة')}</Link>
            <span dir="ltr">{row.baseline?.expectedCloseDate?.slice(0,10) ?? '—'} → {row.expectedCloseDate?.slice(0,10) ?? '—'}</span>
            <span>{categories[kind]}</span>
            {impact != null && <bdi dir="ltr">{code} {impact > 0n ? '+' : ''}{amount(impact)}</bdi>}
            {kind === 'created' && <time dateTime={row.createdAt}>{row.createdAt?.slice(0,10)}</time>}
            {filter === 'bookings' && <span>
              {t('At capture','عند الرصد')} <bdi>{row.baseline?.observedAt.slice(0,10)} · {row.baseline?.amount} {code} × {row.baseline?.probability}%</bdi>
            </span>}
            {reasons.includes('stalled') && <span>{t('In stage since','في المرحلة منذ')} {row.stageEnteredAt?.slice(0,10)}</span>}
            {reasons.length > 0 && <span>{t('Rule-based','حسب القواعد')} · {reasons.map(reason => labels[reason]).join(' · ')}</span>}
            {reasons.length > 0 && <DealFollowUp dealId={row.id} action={labels[reasons[0]]}
              source={'inspection/' + reasons[0]} urgent={reasons[0] !== 'soon'} />}
          </div>)}
          {matches.length > shown && <button type="button" onClick={() => setShown(shown + 25)}>{t('Show more','عرض المزيد')}</button>}
        </>}
    </div>}
  </section>;
}
