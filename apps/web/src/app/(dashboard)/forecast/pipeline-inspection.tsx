'use client';

import { useContext, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useAuthStore } from '@/stores/auth.store';
import { backtest, movement, type InspectedDeal } from './movement';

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
  const items = rows.filter(row => (row.currency ?? '') === code).map(row => ({ row, ...movement(row, today) }));
  const labels = {
    overdue: t('Reconfirm the overdue date', 'أكد تاريخ الإغلاق المتأخر'),
    slipped: t('Check what delayed the buyer', 'راجع سبب تأخر العميل'),
    undated: t('Agree a close date', 'حدد موعد الإغلاق'),
    soon: t('Confirm the next step this week', 'أكد الخطوة التالية هذا الأسبوع'),
  };
  const groups = [
    [ 'all', t('All deals','كل الصفقات'), items ],
    [ 'action', t('Follow up','متابعة'), items.filter(i => i.action) ],
    [ 'slipped', t('Date pushed','تأجيل الإغلاق'), items.filter(i => i.pushed) ],
    [ 'changed', t('Stage changed','تغيرت المرحلة'), items.filter(i => i.changed) ],
    [ 'missing', t('No snapshot','دون سجل سابق'), items.filter(i => !i.row.baseline) ],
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
        : query.isPending ? <p role="status">{t('Loading history…','جار تحميل السجل…')}</p> : <>
          <p>{t('All periods · Current access · Open at capture and due through yesterday (UTC)',
            'كل الفترات · الصلاحيات الحالية · مفتوحة وقت الرصد ومستحقة حتى أمس بالتوقيت العالمي')}</p>
          <p className="font-medium">{totals.count ? <>
            {code} · {t('Weighted estimate','التوقع المرجح')} {fmt(totals.predicted)} · {t('Won','الفوز')} {fmt(totals.won)}
            {' · '}{t('Variance','الفرق')} {fmt(totals.won - totals.predicted)} ({totals.count})
          </> : t('No comparable bookings yet. Weekly captures start on Monday.','لا توجد بيانات للمقارنة بعد. يبدأ الأسبوع يوم الاثنين.')}
          {!!totals.excluded && <> · {t('Incomplete or currency changed','بيانات ناقصة أو عملة مختلفة')} {totals.excluded}</>}</p>
          <div className="flex flex-wrap gap-2">{groups.map(([id,title,list]) =>
            <button key={id} type="button" aria-pressed={filter===id} onClick={() => { setFilter(id); setShown(10); }}
              className="rounded border border-outline-variant px-2 py-1 aria-pressed:bg-primary aria-pressed:text-on-primary">
              {title} ({list.length})</button>)}</div>
          {!matches.length && <p>{t('No matching deals','لا توجد صفقات مطابقة')}</p>}
          {matches.slice(0,shown).map(({row,action}) => <div key={row.id} className="flex flex-wrap justify-between gap-2 border-t border-outline-variant pt-2">
            <Link className="font-medium text-primary underline" href={'/deals/' + encodeURIComponent(row.id)}>{row.name || t('Open deal','فتح الصفقة')}</Link>
            <span dir="ltr">{row.baseline?.expectedCloseDate?.slice(0,10) ?? '—'} → {row.expectedCloseDate?.slice(0,10) ?? '—'}</span>
            <span>{action ? labels[action] : row.status === 'WON' ? t('Won','تم الفوز') : row.status === 'LOST' ? t('Lost','خسارة') : '—'}</span>
          </div>)}
          {matches.length > shown && <button type="button" onClick={() => setShown(shown + 25)}>{t('Show more','عرض المزيد')}</button>}
        </>}
    </div>}
  </section>;
}
