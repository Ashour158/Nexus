'use client';

import { useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';
import { useInvoiceLocale } from './invoice-locale';

type Exception = {
  id: string;
  action: 'FAILED' | 'REFUNDED';
  source: 'MOYASAR' | 'TAP';
  createdAt: string;
  result: { gatewayRef: string; amountMinor: number; currency: string };
};

function valid(row: Exception, currency: string) {
  return !!row?.id && ['FAILED', 'REFUNDED'].includes(row.action) &&
    ['MOYASAR', 'TAP'].includes(row.source) && Number.isFinite(Date.parse(row.createdAt)) &&
    row.result?.currency === currency && typeof row.result.gatewayRef === 'string' &&
    Number.isSafeInteger(row.result.amountMinor) && row.result.amountMinor > 0;
}

export function InvoicePaymentReview({ invoiceId, currency }: { invoiceId: string; currency: string }) {
  const { arabic, locale } = useInvoiceLocale();
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const [revision, refresh] = useState(0);
  const scope = JSON.stringify([tenant, actor, invoiceId, currency, revision]);
  const [result, setResult] = useState<{ scope: string; token: string; rows: Exception[] | null }>();

  useEffect(() => {
    if (!token || !tenant || !actor) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch('/api/finance/invoices/' + encodeURIComponent(invoiceId) + '/payment-link', {
          headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal: controller.signal,
        });
        if (!res.ok) throw new Error();
        const body = await res.json();
        if (body.success !== true || !Array.isArray(body.exceptions) ||
            !body.exceptions.every((row: Exception) => valid(row, currency))) throw new Error();
        if (!controller.signal.aborted) setResult({ scope, token, rows: body.exceptions });
      } catch {
        if (!controller.signal.aborted) setResult({ scope, token, rows: null });
      }
    })();
    return () => controller.abort();
  }, [scope, token, tenant, actor, invoiceId, currency]);

  if (!token || !tenant || !actor) return null;
  const rows = result?.scope === scope && result.token === token ? result.rows : undefined;
  const heading = arabic ? 'مراجعة عمليات الدفع' : 'Payment review';
  return (
    <section aria-label={heading} aria-busy={rows === undefined} className="rounded-lg border border-outline-variant bg-surface p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{heading}</h3>
        <button type="button" className="text-primary underline" onClick={() => refresh(n => n + 1)}>
          {arabic ? 'تحديث العمليات' : 'Refresh payments'}
        </button>
      </div>
      <p role="status" className="mt-1 text-on-surface-variant">
        {rows === undefined ? (arabic ? 'جارٍ التحقق من العمليات…' : 'Checking payment events…')
          : rows === null ? (arabic ? 'تعذّر التحقق من العمليات. حدّث الصفحة أو راجع صلاحياتك.' : 'Payment review unavailable. Refresh or check your access.')
          : !rows.length ? (arabic ? 'لا توجد عمليات بانتظار المراجعة.' : 'No payment events awaiting review.')
          : (arabic ? 'طابق هذه العمليات مع كشف مزوّد الدفع. لم يُعدّل رصيد الفاتورة تلقائيًا.' : 'Compare these events with the provider statement. They did not automatically change the invoice balance.')}
      </p>
      {!!rows?.length && <ul className="mt-2 divide-y divide-outline-variant">
        {rows.map(({ id, action, source, createdAt, result: event }) => (
          <li key={id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
            <strong className="text-error">{action === 'REFUNDED'
              ? (arabic ? 'أبلغ المزوّد عن استرداد' : 'Refund reported')
              : (arabic ? 'فشل الدفع' : 'Payment failed')}</strong>
            <bdi>{source}</bdi>
            <bdi>{new Intl.NumberFormat(locale, { style: 'currency', currency }).format(event.amountMinor / 100)}</bdi>
            <time dateTime={createdAt}>{new Date(createdAt).toLocaleString(locale)}</time>
            <span>{arabic ? 'مرجع العملية' : 'Payment reference'} <bdi dir="ltr" className="break-all">{event.gatewayRef}</bdi></span>
          </li>
        ))}
      </ul>}
    </section>
  );
}
