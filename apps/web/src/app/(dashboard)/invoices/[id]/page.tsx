'use client';

import { accessDenied } from '@/lib/access-denied';

import { apiClients } from '@/lib/api-client';
import { Decimal } from 'decimal.js';
import { RecordTab } from '@/components/layout/record-tabs';
import { useInvoiceLocale } from '@/components/finance/invoice-locale';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useConfirm } from '@/hooks/use-confirm';
import { useParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { TableSkeleton } from '@/components/ui/skeleton';
import { DualDateDisplay } from '@/components/ui/DualDateDisplay';
import {
  useInvoice,
  useInvoicePayments,
  useRecordPayment,
  useVoidInvoice,
  type InvoiceLineItem,
} from '@/hooks/use-invoices';
import { formatCurrency } from '@/lib/format';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';
import { currencyDigits } from '@/lib/currency';
import { ServiceAdvances } from '@/components/finance/ServiceAdvances';
import { InvoiceCredits } from '@/components/finance/InvoiceCredits';
import { InvoicePaymentReview } from '@/components/finance/InvoicePaymentReview';
import { InvoiceRegionalActionsPanel } from '@/components/finance/InvoiceRegionalActionsPanel';

type ReceiptIntent = { amount: string; method: string; reference: string; currency: string };

export default function InvoiceDetailPage() {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const id = useParams<{ id: string }>()?.id ?? '';
  const storageKey = JSON.stringify(['pending-receipt-v1', tenant, actor, id]);
  return <InvoiceScreen key={storageKey} storageKey={storageKey} />;
}

function InvoiceScreen({storageKey}: {storageKey: string}) {
  const { arabic, locale, text } = useInvoiceLocale();
  const tr = (en: string, ar: string) => arabic ? ar : en;
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const actor = useAuthStore(s => s.userId);
  const canRead = hasPermission('invoices:read');
  const { confirm, ConfirmDialog } = useConfirm();
  const invoiceQuery = useInvoice(canRead ? id : '');
  const paymentsQuery = useInvoicePayments(canRead && invoiceQuery.data && !invoiceQuery.isError ? id : '');
  const recordPayment = useRecordPayment();
  const voidInvoice = useVoidInvoice();
  const [delivering, setDelivering] = useState(false);
  const [sending, setSending] = useState(false);

  // The ledger deduplicates by invoice + reference under a row lock. Keep the
  // same reference through retries even if the first response was lost.
  const submitting = useRef(false);
  const [intent, setIntent] = useState<ReceiptIntent | null>(null);
  const [blocked, setBlocked] = useState(true);
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) {
        const item: ReceiptIntent = JSON.parse(saved);
        if (!item.reference || !item.currency || !item.method || !new Decimal(item.amount).gt(0)) return;
        setIntent(item);
      }
      setBlocked(false);
    } catch { setBlocked(true); }
  }, [storageKey]);
  function clearIntent() {
    try { sessionStorage.removeItem(storageKey); setIntent(null); }
    catch { setBlocked(true); }
    setShowPaymentForm(false);
    setPaymentForm({amount:'', method:'BANK_TRANSFER', reference:'', notes:''});
  }
  const [paymentForm, setPaymentForm] = useState({
    amount: '',
    method: 'BANK_TRANSFER',
    reference: '',
    notes: '',
  });
  const [showPaymentForm, setShowPaymentForm] = useState(false);

  const invoice = invoiceQuery.data;
  const payments = paymentsQuery.data ?? [];

  if (!canRead || accessDenied(invoiceQuery.error)) {
    return (
      <div className="p-6">
        <div className="rounded-xl border border-warning/30 bg-warning-container p-4 text-sm text-on-warning-container">
          {text('You do not have permission to view invoices.')}
        </div>
      </div>
    );
  }

  if (invoiceQuery.isLoading) {
    return (
      <div className="space-y-4 p-6">
        <TableSkeleton rows={6} cols={4} />
      </div>
    );
  }

  if (!invoice) {
    return (
      <div className="p-6">
        <div className="rounded-xl border border-error/30 bg-error-container p-4 text-sm text-error">
          {text('Invoice not found.')}
        </div>
      </div>
    );
  }

  const inv = invoice;
  const lineItems = Array.isArray(inv.lineItems) ? inv.lineItems : [];
  const net = new Decimal(inv.netPayableAmount ?? inv.total);
  const paid = new Decimal(inv.paidAmount ?? (inv.status === 'PAID' ? net : 0));
  const pending = new Decimal(inv.pendingChequeAmount ?? 0);
  const balance = ['PAID', 'VOID'].includes(inv.status) ? new Decimal(0) :
    Decimal.max(0, inv.outstandingAmount ?? net.minus(paid).minus(pending));
  const canPay = hasPermission('invoices:update') && balance.gt(0) &&
    ['SENT', 'OVERDUE', 'PARTIAL'].includes(inv.status);
  const existing = intent && payments.find(row => row.reference === intent.reference);
  const reconciled = existing && intent && existing.status === 'COMPLETED' &&
    new Decimal(existing.amount).eq(intent.amount) && existing.currency === intent.currency && existing.method === intent.method;
  const ready = !blocked && paymentsQuery.isSuccess && !paymentsQuery.isFetching;
  const canVoid = !inv.serviceAdvances?.some(a => a.status === 'REFUND_PENDING' || a.status === 'PENDING' || a.status === 'VERIFIED') && !intent && !Number(inv.creditedAmount) && !inv.submissionState && !inv.clearedAt && hasPermission('invoices:void') && paid.isZero() && pending.isZero() &&
    !['VOID', 'PAID', 'PARTIAL'].includes(inv.status) && paymentsQuery.isSuccess &&
    !payments.some(p => p.status === 'COMPLETED');

  function onRecordPayment(e: React.FormEvent) {
    e.preventDefault();
    const amount = new Decimal(paymentForm.amount || 0);
    if (!canPay || !amount.isPositive() || amount.isZero() || amount.gt(balance) || amount.dp() > currencyDigits(inv.currency)) {
      notify.error(tr('Enter a positive amount up to ', 'أدخل مبلغًا موجبًا لا يتجاوز ') + formatCurrency(balance.toString(), inv.currency));
      return;
    }
    if (!ready || submitting.current || existing) return;
    const next = intent ?? { amount: amount.toString(), method: paymentForm.method, currency: inv.currency,
      reference: paymentForm.reference.trim() || 'manual-' + crypto.randomUUID() };
    if (next.currency !== inv.currency || !amount.eq(next.amount) || next.method !== paymentForm.method) {
      notify.error(text('Check the previous receipt before posting a different payment.'));
      return;
    }
    try {
      // Save before dispatch. No notes, tokens or card details are persisted.
      sessionStorage.setItem(storageKey, JSON.stringify(next));
    } catch { setBlocked(true); return; }
    setIntent(next);
    submitting.current = true;
    recordPayment.mutate(
      {
        id,
        data: {
          amount: amount.toNumber(),
          currency: inv.currency,
          method: paymentForm.method as 'BANK_TRANSFER' | 'CREDIT_CARD' | 'ACH' | 'CHECK' | 'WIRE' | 'CRYPTO' | 'OTHER',
          reference: next.reference,
          notes: paymentForm.notes || undefined,
        },
      },
      {
        onSuccess: clearIntent,
        onError: () => {
          setShowPaymentForm(false);
          void paymentsQuery.refetch();
          void invoiceQuery.refetch();
        },
        onSettled: () => { submitting.current = false; },
      }
    );
  }

  return (
    <div className="space-y-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="text-sm text-on-surface-variant">
            <Link href="/invoices" className="hover:text-on-surface">
              {text('Invoices')}
            </Link>
            <span> / </span>
            <span className="font-mono text-xs">{invoice.invoiceNumber}</span>
          </div>

          <RecordTab title={inv.invoiceNumber} />
          <h1 className="mt-1 text-2xl font-semibold text-on-surface">
            {inv.invoiceNumber}
          </h1>
          <p className="text-sm text-on-surface-variant">
            {arabic ? 'الحالة' : 'Status'}: <strong>{arabic ? text(inv.status) : inv.status === 'SENT' ? 'Issued' : inv.status}</strong> · {inv.currency}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link className="rounded-lg border border-outline-variant px-3 py-2 text-sm text-primary"
            href={`/invoices/settlement?invoiceId=${encodeURIComponent(id)}&accountId=${encodeURIComponent(inv.accountId)}`}>
            {text('Settlement & proofs')}
          </Link>
          <a
            href={`/api/finance/invoices/${inv.id}/pdf`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary"
            download
          >
            {text('Download PDF')}
          </a>
          {canPay && !intent && (
            <Button
              type="button"
              disabled={!ready} onClick={() => setShowPaymentForm((s) => !s)}
            >
              {tr('Record Payment','تسجيل دفعة')}
            </Button>
          )}
          {inv.status === 'DRAFT' && hasPermission('invoices:update') && (
            <Button disabled={!!inv.serviceBillingHold || sending || voidInvoice.isPending || !!inv.serviceAdvances?.some(a => a.status === 'PENDING' || a.status === 'REFUND_PENDING')} onClick={async () => {
              const warning = [
                !inv.issuerName && text('No issuing entity configured. Check Legal Entities.'),
                !Number(inv.taxAmount) && text('No tax applied. Check tax settings or verify exemption.'),
              ].filter(Boolean).join(' ');
              if (warning && !await confirm({ title: text('Issue invoice?'), message: warning, confirmLabel: text('Issue anyway'), danger: true })) return;
              setSending(true);
              try {
                await apiClients.finance.post(`/invoices/${id}/send`, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
                // Issue can settle the invoice by applying verified deposits.
                await Promise.all([invoiceQuery.refetch(), paymentsQuery.refetch()]);
                notify.success(text('Invoice issued. Customer delivery is unconfirmed.'));
              } catch {
                void invoiceQuery.refetch();
                void paymentsQuery.refetch();
                notify.error(text('Issue result unconfirmed'), text('Check the invoice status before trying again.'));
              } finally { setSending(false); }
            }}>{sending ? tr('Issuing…','جارٍ الإصدار…') : tr('Issue invoice','إصدار الفاتورة')}</Button>
          )}
          {canVoid && !sending && !delivering && (
            <Button
              type="button"
              variant="destructive"
              onClick={async () => {
                if (await confirm(text('Void this invoice?'), text('Void Invoice'))) voidInvoice.mutate(id);
              }}
            >
              {text('Void')}
            </Button>
          )}
        </div>
      </header>

      {inv.serviceBillingHold && <div role="alert" className="border-s-4 border-amber-600 p-3">
        {inv.serviceBillingHold === 'UNAVAILABLE'
          ? tr('Issue blocked. Desk could not verify coverage.', 'الإصدار موقوف. تعذّر التحقق من تغطية الخدمة.')
          : tr('Issue blocked. Review service approval, resolution and any changed or revoked warranty coverage.',
            'الإصدار موقوف. راجع اعتماد الخدمة وإغلاق التذكرة وأي تغيير أو إلغاء لتغطية الضمان.')}
        <button type="button" className="ms-2 underline" disabled={invoiceQuery.isFetching}
          onClick={() => void invoiceQuery.refetch()}>{tr('Check again','تحقق مجددًا')}</button>
      </div>}
      {inv.sentAt && <p role={inv.issueEvent === 'FAILED' ? 'alert' : 'status'}>
        {inv.issueEvent === 'FAILED' ? text('Invoice issued. Publication failed. Ask an administrator to review the event queue.') :
         inv.issueEvent === 'QUEUED' ? text('Invoice issued. Publication queued.') :
         inv.issueEvent === 'PUBLISHED' ? text('Invoice issued and published internally.') : text('Invoice issued. Publication status unavailable.')}
      </p>}
      {inv.sentAt && <section className="space-y-2 rounded border p-4 text-sm">
        <h2 className="font-medium">{text('Customer delivery')}</h2>
        <p role={inv.customerDelivery?.state === 'FAILED' ? 'alert' : 'status'}>
          {inv.customerDelivery?.state === 'DELIVERED'
            ? tr('Delivered. Provider confirmation received ', 'تم التسليم. استُلم تأكيد المزوّد في ') + new Date(inv.customerDelivery.updatedAt).toLocaleString(locale) + '.'
            : inv.customerDelivery?.state === 'FAILED' ? text('Delivery failed. Retry uses the original delivery request.')
            : inv.customerDelivery?.state === 'QUEUED' ? text('Queued with provider. Delivery is not confirmed.')
            : inv.customerDelivery?.state === 'SUBMITTING' ? text('Delivery request in progress. Check again shortly.')
            : text('Customer delivery is unconfirmed.')}
        </p>
        {inv.customerDelivery?.state !== 'DELIVERED' && (!inv.deliveryConfigured
          ? <p>{text('Automated delivery is unavailable. Verify receipt with your customer.')}</p>
          : hasPermission('invoices:update') && ['SENT','PARTIAL','OVERDUE','PAID'].includes(inv.status) &&
            <Button type="button" disabled={delivering || voidInvoice.isPending} onClick={async () => {
              if (inv.customerDelivery?.state !== 'QUEUED' && !await confirm({
                title:text('Deliver this invoice?'),
                message:text('The configured provider will use the verified billing recipient for this account. This does not issue another invoice.'),
                confirmLabel:text('Request delivery'),
              })) return;
              setDelivering(true);
              try {
                await apiClients.finance.post('/invoices/'+id+'/delivery',{confirm:true});
                if ((await invoiceQuery.refetch()).isError) throw new Error();
              } catch {
                notify.error(text('Delivery status unavailable'),text('Refresh this invoice to check the result before retrying.'));
              } finally { setDelivering(false); }
            }}>{delivering ? text('Checking…') : inv.customerDelivery?.state === 'QUEUED' ? text('Check delivery')
                : inv.customerDelivery ? text('Retry delivery') : text('Deliver invoice')}</Button>)}
      </section>}
      {(!inv.issuerName || !Number(inv.taxAmount)) && (
        <p role="status" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {!inv.issuerName && text('No issuing entity configured. Check Legal Entities.') + ' '}
          {!Number(inv.taxAmount) && text('No tax applied. Verify tax settings or exemption.')}
        </p>
      )}
      {canPay && blocked && <p role="alert">{text('Allow session storage to safely record receipts. No new payment can be submitted here.')}</p>}
      {intent && !recordPayment.isPending && hasPermission('invoices:update') && <aside role="status" className="rounded border p-4">
        <p>{reconciled ? text('Receipt already recorded. Do not submit it again.') : existing ?
          text('This reference belongs to a different receipt. Reconcile the ledger before proceeding.') :
          text('Payment unconfirmed. Check the ledger or retry with the same reference.')}</p>
        <p>{formatCurrency(intent.amount, intent.currency)} · {intent.method} · {intent.reference}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button disabled={paymentsQuery.isFetching} onClick={() => {void paymentsQuery.refetch(); void invoiceQuery.refetch();}}>{text('Check receipts')}</Button>
          {canPay && !existing && !showPaymentForm && <Button disabled={!ready} onClick={() => {
            setPaymentForm({amount:intent.amount,method:intent.method,reference:intent.reference,notes:paymentForm.notes});
            setShowPaymentForm(true);
          }}>{text('Retry same receipt')}</Button>}
          <Button variant="secondary" disabled={!ready} onClick={async () => {
            if (reconciled || await confirm({title:text('Finish reconciliation?'), message:text('Confirm you have checked the ledger and bank reference before starting a different receipt.'),confirmLabel:text('Checked ledger'),danger:true})) clearIntent();
          }}>{reconciled ? text('Acknowledge receipt') : text('Finish reconciliation')}</Button>
        </div>
      </aside>}
      {canPay && showPaymentForm && !existing && (
        <form
          onSubmit={onRecordPayment}
          className="max-w-md space-y-3 rounded-lg border border-outline-variant bg-surface p-4"
        >
          <h3 className="text-sm font-semibold text-on-surface">{text('Record payment')}</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-on-surface-variant">{text('Amount')}</label>
              <input
                type="number"
                step={10 ** -currencyDigits(inv.currency)} max={balance.toString()} aria-label={text('Payment amount')} readOnly={Boolean(intent)}
                value={paymentForm.amount}
                onChange={(e) => setPaymentForm((f) => ({ ...f, amount: e.target.value }))}
                className="mt-1 w-full rounded border border-outline-variant px-3 py-2 text-sm"
                required
              />
            </div>
            <div>
              <label className="block text-xs text-on-surface-variant">{text('Method')}</label>
              <select
                value={paymentForm.method} disabled={Boolean(intent)}
                onChange={(e) => setPaymentForm((f) => ({ ...f, method: e.target.value }))}
                className="mt-1 w-full rounded border border-outline-variant px-3 py-2 text-sm"
              >
                <option value="BANK_TRANSFER">{text('Bank Transfer')}</option>
                <option value="CREDIT_CARD">{text('Credit Card')}</option>
                <option value="ACH">ACH</option>
                <option value="CHECK">{text('Check')}</option>
                <option value="WIRE">{text('Wire')}</option>
                <option value="CRYPTO">{text('Crypto')}</option>
                <option value="OTHER">{text('Other')}</option>
              </select>
            </div>
          </div>
          <div>
            <label className="block text-xs text-on-surface-variant">{text('Reference')}</label>
            <input
              value={intent?.reference ?? paymentForm.reference} readOnly={Boolean(intent)} aria-label={text('Payment reference')}
              onChange={(e) => setPaymentForm((f) => ({ ...f, reference: e.target.value }))}
              className="mt-1 w-full rounded border border-outline-variant px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-on-surface-variant">{text('Notes')}</label>
            <textarea
              value={paymentForm.notes}
              onChange={(e) => setPaymentForm((f) => ({ ...f, notes: e.target.value }))}
              rows={2}
              className="mt-1 w-full rounded border border-outline-variant px-3 py-2 text-sm"
            />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={recordPayment.isPending || !ready}>
              {recordPayment.isPending ? text('Saving…') : text('Save payment')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setShowPaymentForm(false)}
            >
              {text('Cancel')}
            </Button>
          </div>
        </form>
      )}

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        <Metric label={text('Gross subtotal (before discount)')} value={formatCurrency(Number(inv.subtotal), inv.currency)} />
        <Metric label={text('Line discounts')} value={formatCurrency(Number(inv.discountAmount ?? 0), inv.currency)} />
        <Metric label={text('Net before tax')} value={formatCurrency(new Decimal(inv.subtotal).minus(inv.discountAmount ?? 0).toString(), inv.currency)} />
        <Metric label={text('Tax on net')} value={formatCurrency(Number(inv.taxAmount ?? 0), inv.currency)} />
        <Metric label={text('Total')} value={formatCurrency(Number(inv.total), inv.currency)} />
        <Metric label={text('Withholding tax')} value={formatCurrency(inv.withholdingAmount ?? 0, inv.currency)} />
        <Metric label={text('Net payable')} value={formatCurrency(net.toString(), inv.currency)} />
        <Metric label={text('Deposited cheques')} value={formatCurrency(pending.toString(), inv.currency)} />
        <Metric label={text('Credited')} value={formatCurrency(inv.creditedAmount ?? '0', inv.currency)} />
        <Metric label={text('Paid')} value={formatCurrency(paid.toString(), inv.currency)} />
        <Metric label={text('Balance due')} value={formatCurrency(balance.toString(), inv.currency)} />
      </section>

      {hasPermission('invoices:update') && <ServiceAdvances invoice={inv} actor={actor} canReview={hasPermission('invoices:void')} />}
      {inv.serviceContribution !== undefined && (
        <section className="rounded-lg border border-outline-variant bg-surface p-4">
          <h2 className="text-sm font-semibold">{text('Estimated service contribution')}</h2>
          {inv.serviceContribution ? <>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Metric label={text('Revenue after credits, excluding tax')} value={formatCurrency(inv.serviceContribution.netRevenue, inv.currency)} />
              <Metric label={text('Quoted cost')} value={formatCurrency(inv.serviceContribution.quotedCost, inv.currency)} />
              <Metric label={text('Contribution')} value={formatCurrency(inv.serviceContribution.contribution, inv.currency)} />
            </div>
            <p className="mt-2 text-xs">{text('Uses original quoted costs. Credits reduce revenue. Actual labor, overhead and recovered costs are excluded.')}</p>
          </> : <p className="mt-2 text-sm">{text('Verified costs or matching invoice lines are unavailable.')}</p>}
        </section>
      )}

      <section className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <div className="rounded-lg border border-outline-variant bg-surface">
            <div className="border-b border-outline-variant px-4 py-3">
              <h2 className="text-sm font-semibold text-on-surface">{text('Line items')}</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-surface-container-low text-start text-xs uppercase text-on-surface-variant">
                  <tr>
                    <th className="px-4 py-2">{text('Description')}</th>
                    <th className="px-4 py-2 text-end">{text('Qty')}</th>
                    <th className="px-4 py-2 text-end">{text('List price')}</th>
                    <th className="px-4 py-2 text-end">{text('Line discount')}</th>
                    <th className="px-4 py-2 text-end">{text('Net unit price')}</th>
                    <th className="px-4 py-2 text-end">{text('Net line total')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {lineItems.map((item: InvoiceLineItem, idx: number) => {
                    const pricing = invoiceLinePricing(item);
                    return (
                    <tr key={idx}>
                      <td className="px-4 py-2">
                        <div className="font-medium text-on-surface">
                          {item.productName ?? item.description ?? 'Item'}
                        </div>
                      </td>
                      <td className="px-4 py-2 text-end tabular-nums">
                        {item.quantity ?? 1}
                      </td>
                      <td className="px-4 py-2 text-end font-mono text-xs">
                        {formatCurrency(pricing.listPrice, invoice.currency)}
                      </td>
                      <td className="px-4 py-2 text-end font-mono text-xs">
                        {formatCurrency(pricing.lineDiscount, invoice.currency)}
                        <span className="ml-1 text-on-surface-variant">({pricing.discountPct}%)</span>
                      </td>
                      <td className="px-4 py-2 text-end font-mono text-xs">
                        {formatCurrency(pricing.netUnitPrice, invoice.currency)}
                      </td>
                      <td className="px-4 py-2 text-end font-mono text-xs">
                        {formatCurrency(pricing.netLineTotal, invoice.currency)}
                      </td>
                    </tr>
                    );
                  })}
                  {lineItems.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-6 text-center text-sm text-on-surface-variant">
                        {text('No line items.')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <aside className="space-y-4">
          <div className="rounded-lg border border-outline-variant bg-surface p-4 text-sm">
            <h2 className="font-semibold text-on-surface">{text('Invoice details')}</h2>
            <dl className="mt-3 space-y-2 text-on-surface-variant">
              <div className="flex justify-between gap-2">
                <dt>{text('Account')}</dt>
                <dd className="font-mono text-xs">
                  <Link href={`/accounts/${inv.accountId}`} className="text-primary hover:underline">
                    {inv.accountName || text('Customer unavailable')}
                  </Link>
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>{text('Due date')}</dt>
                <dd>
                  {inv.dueDate ? (
                    <DualDateDisplay date={inv.dueDate} showHijri className="text-on-surface" />
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>{text('Created')}</dt>
                <dd>
                  <DualDateDisplay date={inv.createdAt} showHijri className="text-on-surface" />
                </dd>
              </div>
              {Object.entries({ Issued: inv.issuedAt, 'Issue event created': inv.sentAt, Cleared: inv.clearedAt,
                Overdue: inv.overdueAt, Paid: inv.paidAt, Voided: inv.voidedAt }).map(([label, date]) =>
                date && <div key={label} className="flex justify-between gap-2">
                  <dt>{text(label)}</dt>
                  <dd><time dateTime={date}>{new Date(date).toLocaleString(locale)}</time></dd>
                </div>)}
              {inv.submissionState && <div className="flex justify-between gap-2">
                <dt>{text('Tax submission')}</dt><dd>{text(inv.submissionState)}</dd>
              </div>}
            </dl>
          </div>

          <div className="rounded-lg border border-outline-variant bg-surface p-4 text-sm">
            <h2 className="font-semibold text-on-surface">{text('Payment history')}</h2>
            {paymentsQuery.isLoading ? (
              <p className="mt-2 text-xs text-on-surface-variant">{text('Loading…')}</p>
            ) : paymentsQuery.isError ? (
              <div role="alert" className="mt-2 text-sm">
                {text('Payment history unavailable.')}{' '}
                <button className="underline" onClick={() => void paymentsQuery.refetch()}>{text('Retry')}</button>
              </div>
            ) : payments.length === 0 ? (
              <p className="mt-2 text-xs text-on-surface-variant">{paid.gt(0) ? text('No itemized receipts available for this balance.') : text('No payments recorded.')}</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {payments.map((p) => (
                  <li key={p.id} className="flex items-center justify-between border-t border-outline-variant pt-2 first:border-t-0 first:pt-0">
                    <div>
                      <p className="font-medium text-on-surface">
                        {formatCurrency(Number(p.amount), p.currency)}
                      </p>
                      <p className="text-xs text-on-surface-variant">{text(p.method)} · {text(p.status)}</p>
                      {p.reference && <p className="break-all text-xs">{p.reference}</p>}
                      {p.notes && <p className="break-words text-xs">{p.notes}</p>}
                    </div>
                    <p className="text-xs text-on-surface-variant">
                      {p.paidAt ? new Date(p.paidAt).toLocaleDateString(locale) : '—'}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      </section>
      {inv.status !== 'DRAFT' && <InvoicePaymentReview invoiceId={inv.id} currency={inv.currency} />}
      {inv.status !== 'DRAFT' && <InvoiceCredits invoice={inv} canCorrect={hasPermission('invoices:void')} />}
      {hasPermission('invoices:update') && !inv.serviceBillingHold && <InvoiceRegionalActionsPanel
        key={inv.id + '-' + balance}
        invoiceId={inv.id}
        outstanding={balance.toNumber()}
        enabledProviders={inv.enabledProviders}
        submitted={Boolean(inv.clearedAt || inv.submissionState)}
        invoiceNumber={inv.invoiceNumber}
        currency={inv.currency}
        status={inv.status}
      />}
      {ConfirmDialog}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-outline-variant bg-surface p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-on-surface-variant">{label}</p>
      <p className="mt-1 text-lg font-bold text-on-surface">{value}</p>
    </div>
  );
}

function invoiceLinePricing(item: InvoiceLineItem) {
  const quantity = new Decimal(item.quantity ?? 1);
  const listPrice = new Decimal(item.listPrice ?? item.unitPrice ?? 0);
  const pct = Decimal.clamp(item.discountPercent ?? 0, 0, 100);
  const discount = item.discountAmount ?? listPrice.times(pct).div(100);
  const unit = item.listPrice != null ? new Decimal(item.unitPrice ?? 0) : listPrice.minus(discount);
  return {
    listPrice: listPrice.toString(), discountPct: pct.toDecimalPlaces(2).toString(),
    lineDiscount: quantity.times(discount).toString(), netUnitPrice: unit.toString(),
    netLineTotal: String(item.total ?? unit.times(quantity)),
  };
}
