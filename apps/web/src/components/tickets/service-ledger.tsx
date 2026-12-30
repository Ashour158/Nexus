'use client';

import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useContext, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { formatDateTime } from '@/lib/format';

const labels = {
  LABOR: 'Labor', PARTS: 'Parts', TRAVEL: 'Travel', VENDOR: 'Vendor', OTHER: 'Other direct cost',
  REVENUE: 'Recognized service revenue',
};
type Line = {
  id: string; sourceLine: string; amount: string; currency: string; category: keyof typeof labels;
  workAuthorization?: { serviceCaseRef: string; verifiedById: string; verifiedAt: string } | null;
  laborReview?: { shiftLine: string; rateReference: string; workDate: string; minutes: number; overheadPolicy: string;
    overheadBps: number; overheadAmount: string; reviewerId: string; reviewedAt: string } | null;
  isReversal?: boolean; actorId: string; createdAt: string; reversed: boolean; reason: string | null;
};
type Statement = {
  allocations?: Array<{ currency: string; reviewed: number; lines: number; overhead: string | null; afterOverhead: string | null }>;
  bySource?: Array<{ source: 'CRM' | 'DESK'; currency: string; costs: string; revenue: string;
    labor: string | null; contribution: string | null; marginPercent: string | null }>;
  breakdown?: Array<{ currency: string; marginPercent: string | null; costLines: { category: keyof typeof labels; amount: string }[] }>;
  totals: Array<{ currency: string; costs: string; revenue: string; contribution: string | null }>;
  entries: Line[]; hasMore: boolean;
};
type TicketProps = { ticketId: string; userName: (id: string) => string };

export function ServiceLedger(props: TicketProps) {
  const tenantId = useAuthStore(s => s.tenantId);
  const userId = useAuthStore(s => s.userId);
  const financial = useAuthStore(s => !s.hasPermission('tickets:read'));
  const read = useAuthStore(s => (s.hasPermission('tickets:read') || s.hasPermission('invoices:read')) && s.hasPermission('billing:read'));
  const write = useAuthStore(s => s.hasPermission('tickets:update') && s.hasPermission('billing:manage'));
  if (!read || !tenantId || !userId) return null;
  return <Ledger key={[tenantId, userId, props.ticketId, write, financial].join('/')} {...props} tenantId={tenantId} userId={userId} write={write && !financial} financial={financial} />;
}

function Ledger({ ticketId, userName, tenantId, userId, write, financial }: TicketProps & {
  tenantId: string; userId: string; write: boolean; financial: boolean;
}) {
  const arabic = useContext(NavigationLocale) === 'ar';
  const t = (en: string, ar: string) => arabic ? ar : en;
  const categories = arabic ? {
    LABOR: 'العمالة', PARTS: 'قطع الغيار', TRAVEL: 'الانتقالات', VENDOR: 'المورد', OTHER: 'تكاليف مباشرة أخرى',
    REVENUE: 'إيرادات الخدمة المعترف بها',
  } : labels;
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(false);
  const [reverse, setReverse] = useState<Line | null>(null);
  const [review, setReview] = useState<Line | null>(null);
  const [desk, setDesk] = useState(false);
  const [revision, setRevision] = useState(0);
  const key = ['ticket-finance', tenantId, userId, ticketId, financial];
  const url = '/tickets/' + encodeURIComponent(ticketId) + (financial ? '/service-contribution' : '/service-ledger');
  const ledger = useQuery({
    queryKey: [...key, page], retry: false, enabled: open, gcTime: 0, staleTime: 0, refetchOnMount: 'always',
    queryFn: ({ signal }) => apiClients.tickets.get<Statement>(url, {
      params: { page }, signal, accountWriter: { tenantId, userId },
    }),
  });
  const post = useMutation({
    retry: false,
    mutationFn: async (body: Record<string, string>) => {
      if (body.entryId) {
        const receipt = await apiClients.tickets.post<{ id: string }>(url + '/labor-reviews', {
          ...body, minutes: Number(body.minutes), overheadBps: Number(body.overheadBps), verified: true,
        }, { accountWriter: { tenantId, userId } });
        if (!receipt?.id) throw new Error('No labor review receipt returned.');
        return receipt;
      }
      const { serviceCaseRef, ...entry } = body;
      if (serviceCaseRef) {
        entry.sourceLine = 'DESK:' + entry.sourceLine.replace(/^desk:/i, '');
        const grant = await apiClients.tickets.post<{ id: string }>(url + '/authorizations', {
          serviceCaseRef, verified: true, category: entry.category, sourceLine: entry.sourceLine,
          amount: entry.amount, currency: entry.currency,
        }, { accountWriter: { tenantId, userId } });
        if (!grant?.id) throw new Error('No work authorization receipt returned.');
        entry.workAuthorizationId = grant.id;
      }
      const receipt = await apiClients.tickets.post<{ id: string }>(url, entry, { accountWriter: { tenantId, userId } });
      if (!receipt?.id) throw new Error('No posting receipt returned.');
      return receipt;
    },
    onSuccess: async () => {
      setPage(1);
      setReverse(null);
      setReview(null);
      setDesk(false);
      setRevision(x => x + 1);
      await qc.invalidateQueries({ queryKey: key });
    },
  });
  const status = (post.error as { response?: { status: number } } | null)?.response?.status;
  const uncertain = post.isError && (!status || status === 408 || status >= 500);
  const blocked = post.isPending || uncertain;
  const reviewing = !!review;
  const editing = reviewing || !!reverse;
  return <section className="mt-4 rounded-xl border bg-surface p-4 text-sm">
    <button type="button" aria-expanded={open} className="font-semibold underline" onClick={() => setOpen(!open)}>
      {open ? t('Hide service costs and contribution', 'إخفاء تكاليف الخدمة وهامش المساهمة') : t('Show service costs and contribution', 'عرض تكاليف الخدمة وهامش المساهمة')}
    </button>
    {open && <>
      <p className="my-2 text-on-surface-variant">{t('Only posted evidence for this ticket. Contribution subtracts recorded direct costs from recorded service revenue in each currency. Direct contribution excludes overhead. Reviewed labor allocations appear separately and do not bill the customer.', 'تُعرض القيود المرحلة لهذه التذكرة فقط. يُحسب هامش المساهمة بطرح التكاليف المباشرة من إيراد الخدمة لكل عملة. تظهر التكاليف غير المباشرة المعتمدة بشكل مستقل ولا تُضاف إلى فاتورة العميل.')}</p>
      {ledger.isError ? <p role="alert">{t('Ledger unavailable.', 'سجل التكاليف غير متاح.')} <button type="button" className="underline" onClick={() => void ledger.refetch()}>{t('Retry', 'إعادة المحاولة')}</button></p>
        : ledger.isFetching ? <p role="status">{t('Checking entries…', 'جارٍ التحقق من القيود…')}</p> : ledger.data && <>
          {ledger.data.totals.length === 0 && <p>{t('No financial evidence posted.', 'لا توجد قيود مالية مرحلة.')}</p>}
          {ledger.data.totals.map(total => <p key={total.currency} className="my-2 font-semibold tabular-nums">
            {total.currency} · {t('Revenue', 'الإيراد')} {total.revenue} · {t('Costs', 'التكاليف')} {total.costs} · {t('Contribution', 'هامش المساهمة')} {total.contribution ?? t('Needs both revenue and cost evidence', 'يلزم إثبات الإيراد والتكلفة')}
          </p>)}
          {ledger.data.breakdown?.map(row => <div key={row.currency} className="mb-2 tabular-nums">
            {row.marginPercent !== null && <p>{row.currency} · {t('Direct margin', 'الهامش المباشر')} {row.marginPercent}%</p>}
            <ul>{row.costLines.map(cost => <li key={cost.category}>{categories[cost.category]} · {row.currency} {cost.amount}</li>)}</ul>
          </div>)}
          {ledger.data.allocations?.map(row => <div key={row.currency} className="my-2 tabular-nums">
            <p>{row.currency} · {t('Reviewed labor lines', 'بنود العمالة المعتمدة')} {row.reviewed} / {row.lines}</p>
            {row.overhead === null ? <p>{t('Overhead unavailable until all active labor lines have independent reviews.', 'لن تظهر التكاليف غير المباشرة إلا بعد مراجعة جميع بنود العمالة السارية من مسؤول مستقل.')}</p> :
              <p>{t('Allocated overhead', 'التكاليف غير المباشرة الموزعة')} {row.overhead} · {t('Contribution after overhead', 'هامش المساهمة بعد التوزيع')} {row.afterOverhead ?? t('Needs revenue evidence', 'يلزم إثبات الإيراد')}</p>}
          </div>)}
          {!!ledger.data.bySource?.length && <details className="my-3">
            <summary>{t('Reconcile by work source', 'المطابقة حسب مصدر العمل')}</summary>
            <p>{t('Desk includes manually verified case references. Missing labor is unknown. Amounts exclude reversed entries.', 'يشمل Desk مراجع الحالات التي تم التحقق منها يدويًا. لا تُحسب العمالة غير المسجلة بقيمة صفرية. تُستبعد القيود المعكوسة.')}</p>
            {ledger.data.bySource.map(row => <div key={row.source + row.currency} className="my-2 tabular-nums">
              <strong>{row.source === 'DESK' ? 'Desk' : 'CRM'} / {row.currency}</strong>
              <p>{t('Labor', 'العمالة')} {row.labor ?? t('unknown', 'غير معروف')} · {t('Total direct costs', 'إجمالي التكاليف المباشرة')} {row.costs} · {t('Revenue', 'الإيراد')} {row.revenue}</p>
              <p>{t('Contribution', 'هامش المساهمة')} {row.contribution ?? t('unknown', 'غير معروف')} · {t('Margin', 'الهامش')} {row.marginPercent === null ? t('unknown', 'غير معروف') : row.marginPercent + '%'}</p>
            </div>)}
          </details>}
          <ul className="divide-y">
            {ledger.data.entries.map(entry => <li className="space-y-1 break-words py-2" key={entry.id}>
              <strong>{entry.reason || entry.isReversal ? t('Reversal · ', 'عكس · ') : ''}{categories[entry.category]} · {entry.amount} {entry.currency}</strong>
              <p>{entry.sourceLine} · {userName(entry.actorId)} · {formatDateTime(entry.createdAt, arabic ? 'ar' : 'en-US')}</p>
              {entry.workAuthorization && <p>{t('Desk case', 'حالة Desk')} {entry.workAuthorization.serviceCaseRef} · {t('Verified by', 'تحقق منه')} {userName(entry.workAuthorization.verifiedById)} · {formatDateTime(entry.workAuthorization.verifiedAt, arabic ? 'ar' : 'en-US')}</p>}
              {entry.reason && <p>{entry.reason}</p>}
              {entry.laborReview && <p>{t('Shift', 'الوردية')} {entry.laborReview.shiftLine} · {entry.laborReview.workDate} · {entry.laborReview.minutes} {t('min', 'دقيقة')} · {t('Rate', 'التعرفة')} {entry.laborReview.rateReference} · {t('Overhead', 'التكاليف غير المباشرة')} {entry.laborReview.overheadPolicy} ({entry.laborReview.overheadBps / 100}%) · {entry.currency} {entry.laborReview.overheadAmount} · {t('Reviewed by', 'راجعه')} {userName(entry.laborReview.reviewerId)} · {formatDateTime(entry.laborReview.reviewedAt, arabic ? 'ar' : 'en-US')}</p>}
              {write && entry.category === 'LABOR' && !entry.reason && !entry.reversed && !entry.laborReview &&
                (entry.actorId === userId || entry.workAuthorization?.verifiedById === userId
                  ? <p>{t('Awaiting another finance reviewer.', 'بانتظار مراجع مالي آخر.')}</p>
                  : <button type="button" className="block max-w-full text-start underline" disabled={blocked || editing}
                    onClick={() => { post.reset(); setReview(entry); }}>{t('Review labor', 'مراجعة العمالة')} <bdi className="break-all">{entry.sourceLine}</bdi></button>)}
              {entry.reversed ? t('Reversed', 'معكوس') : write && !entry.reason &&
                <button type="button" disabled={blocked || editing} className="block max-w-full text-start underline" onClick={() => { post.reset(); setReverse(entry); }}>
                  {t('Reverse', 'عكس')} <bdi className="break-all">{entry.sourceLine}</bdi>
                </button>}
            </li>)}
          </ul>
          <div className="flex gap-4">
            <button type="button" className="underline" disabled={blocked || editing || page === 1} onClick={() => setPage(page - 1)}>{t('Newer entries', 'القيود الأحدث')}</button>
            <button type="button" className="underline" disabled={blocked || editing || !ledger.data.hasMore} onClick={() => setPage(page + 1)}>{t('Older entries', 'القيود الأقدم')}</button>
          </div>
        </>}
      {write && ledger.data && !ledger.isError && <form key={reverse?.id ?? review?.id ?? revision} className="mt-4" onSubmit={event => {
        event.preventDefault();
        if (blocked) return;
        const fields = new FormData(event.currentTarget);
        const body: Record<string, string> = review ? { entryId: review.id, currency: review.currency } : { requestId: crypto.randomUUID() };
        fields.forEach((value, name) => { body[name] = String(value).trim(); });
        if (reverse) body.reversalOfId = reverse.id;
        post.mutate(body);
      }}>
        <fieldset disabled={blocked} className="grid min-w-0 grid-cols-1 gap-3 [&_input]:block [&_input]:w-full [&_select]:block [&_select]:w-full">
          {review ? <>
            <legend className="max-w-full break-all">{t('Review', 'مراجعة')} {review.sourceLine} · {review.currency} {review.amount}</legend>
            <p>{t('Use approved payroll and allocation documents. Enter references without employee names. Incorrect postings must be reversed.', 'استخدم مستندات الرواتب والتوزيع المعتمدة. أدخل المراجع دون أسماء الموظفين. يجب عكس القيود الخاطئة.')}</p>
            <label>{t('Unique timesheet line', 'مرجع فريد لبند سجل الدوام')}<input required name="shiftLine" minLength={3} maxLength={120} /></label>
            <label>{t('Work date', 'تاريخ العمل')}<input type="date" required name="workDate" max={new Date().toISOString().slice(0, 10)} /></label>
            <label>{t('Worked minutes', 'دقائق العمل')}<input type="number" min={1} max={1440} required name="minutes" /></label>
            <label>{t('Approved rate reference', 'مرجع التعرفة المعتمدة')}<input required name="rateReference" minLength={3} maxLength={120} /></label>
            <label>{t('Hourly cost in', 'تكلفة الساعة بعملة')} {review.currency}<input inputMode="decimal" required name="hourlyRate" maxLength={20} /></label>
            <label>{t('Overhead policy reference', 'مرجع سياسة توزيع التكاليف غير المباشرة')}<input required name="overheadPolicy" minLength={3} maxLength={120} /></label>
            <label>{t('Overhead in basis points (1500 = 15%)', 'التكاليف غير المباشرة بنقاط الأساس (1500 = 15%)')}<input type="number" min={0} max={1000000} required name="overheadBps" /></label>
            <label><input type="checkbox" required />{t('I checked the approved shift, cost rate and overhead policy independently.', 'راجعت بشكل مستقل الوردية والتعرفة وسياسة توزيع التكاليف غير المباشرة المعتمدة.')}</label>
            <button type="button" onClick={() => { setReview(null); post.reset(); }}>{t('Cancel review', 'إلغاء المراجعة')}</button>
          </> : reverse ? <>
            <legend className="max-w-full break-all">{t('Reverse', 'عكس')} {reverse.sourceLine} · {reverse.amount} {reverse.currency}</legend>
            <label>{t('Reason for reversal', 'سبب العكس')}<input name="reason" required minLength={3} maxLength={250} /></label>
            <button type="button" onClick={() => { setReverse(null); post.reset(); }}>{t('Cancel reversal', 'إلغاء العكس')}</button>
          </> : <>
            <legend className="max-w-full break-all">{t('Record a posted accounting line', 'تسجيل قيد محاسبي مرحل')}</legend>
            <label>{t('Category', 'الفئة')}<select name="category" required defaultValue="">
              <option value="" disabled>{t('Select a category', 'اختر الفئة')}</option>
              {Object.entries(categories).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select></label>
            <div className="grid grid-cols-2 gap-2">
              <label>{t('Currency', 'العملة')}<select name="currency" required defaultValue="">
                <option value="" disabled>{t('Select currency', 'اختر العملة')}</option>
                {Intl.supportedValuesOf('currency').map(code => <option key={code}>{code}</option>)}
              </select></label>
              <label>{t('Actual amount', 'المبلغ الفعلي')}<input name="amount" required inputMode="decimal" maxLength={20} /></label>
            </div>
            <label>{t('Unique accounting line reference', 'مرجع فريد لبند القيد المحاسبي')}<input name="sourceLine" required minLength={3} maxLength={desk ? 115 : 120} placeholder="GL-2026-418/2" /></label>
            <label><input type="checkbox" checked={desk} onChange={event => setDesk(event.target.checked)} />{t('Linked to a Desk case', 'مرتبط بحالة في Desk')}</label>
            {desk && <>
              <label>{t('Desk organization and case reference', 'مرجع المؤسسة والحالة في Desk')}<input required name="serviceCaseRef" minLength={3} maxLength={120} placeholder="ORG1/CASE-02" /></label>
              <label><input type="checkbox" required />{t('I verified the case, source line and exact amount. Authorize this entry once.', 'تحققت من الحالة والبند الأصلي والمبلغ الدقيق. أوافق على تسجيل القيد مرة واحدة.')}</label>
            </>}
            <p>{t('Use a distinct source line for each entry. Never enter an estimate or use the full invoice amount as recognized revenue.', 'استخدم بندًا فريدًا لكل قيد. لا تُدخل تقديرًا ولا تسجّل كامل مبلغ الفاتورة كإيراد معترف به.')}</p>
          </>}
          <button className="justify-self-start rounded-md bg-primary px-3 py-2 text-on-primary" type="submit">
            {review ? t('Confirm labor review', 'تأكيد مراجعة العمالة') : reverse ? t('Confirm reversal', 'تأكيد العكس') : t('Record entry', 'تسجيل القيد')}
          </button>
        </fieldset>
      </form>}
      {post.isSuccess && <p role="status">{t('Ledger entry confirmed.', 'تم تأكيد القيد.')}</p>}
      {post.isError && <p role="alert">{uncertain ? <>{t('Posting unconfirmed.', 'لم يتأكد التسجيل.')}{' '}
        <button type="button" className="underline" onClick={() => post.mutate(post.variables)}>{t('Retry same posting', 'إعادة محاولة تسجيل القيد نفسه')}</button>
      </> : t(post.error.message, status === 403 ? 'يجب أن يتحقق مراجع مالي آخر من القيد.' : status === 409 ? 'المرجع مستخدم أو تغير القيد. راجع السجل أولًا.' : 'تحقق من البيانات ومطابقة المبلغ والعملة والتعرفة.')}</p>}
    </>}
  </section>;
}
