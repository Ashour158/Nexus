'use client';

import { ServiceAdvances } from '@/components/finance/ServiceAdvances';
import { recordUnavailable } from '@/lib/finance-read';

import { FinanceAccess } from '@/components/finance/finance-access';

import { useReadableId } from '@/hooks/use-record-visibility';
import { useCustomerLabels } from '@/hooks/use-customer-labels';
import { CustomerLabel } from '@/components/finance/customer-label';
import { useDeal } from '@/hooks/use-deals';
import { useProduct } from '@/hooks/use-products';
import { useQuote } from '@/hooks/use-quotes';
import { currencyDigits } from '@/lib/currency';
import { Decimal } from 'decimal.js';
import { useAuthStore } from '@/stores/auth.store';
import { RecordTab } from '@/components/layout/record-tabs';
import { useState, type JSX } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, FileText, Loader2, ReceiptText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PaymentSchedulePanel, usePaymentSchedule } from '@/components/finance/PaymentSchedulePanel';
import { CardSkeleton } from '@/components/ui/skeleton';
import { formatCurrency, formatDate } from '@/lib/format';
import {
  useOrder,
  type SalesOrder,
  useOrderLifecycle,
  useCreateInvoiceFromOrder,
  type OrderLineItem,
} from '@/hooks/use-orders';

const STATUS_STYLES: Record<string, string> = {
  DRAFT: 'bg-surface-container-high text-on-surface-variant',
  PENDING_APPROVAL: 'bg-warning-container text-warning',
  CONFIRMED: 'bg-primary-container text-primary',
  FULFILLING: 'bg-primary-container text-primary',
  FULFILLED: 'bg-success-container text-success',
  CANCELLED: 'bg-error-container text-error line-through',
  CLOSED: 'bg-surface-container-high text-on-surface-variant',
};

// Invoicing an order only makes sense once it is committed.
const INVOICEABLE = new Set(['CONFIRMED', 'FULFILLING', 'FULFILLED', 'CLOSED']);

function lineLabel(item: OrderLineItem, i: number): string {
  return [item.description, item.productName, item.name, item.sku].find((name): name is string =>
    typeof name === 'string' && Boolean(name.trim()) && !name.includes(item.productId ?? '\0')) ?? `Line ${i + 1}`;
}

function ProductLabel({item,index}:{item:OrderLineItem;index:number}) {
  const label = lineLabel(item,index);
  const canRead = useAuthStore(s => s.hasPermission('products:read'));
  const product = useProduct(canRead && label === `Line ${index+1}` ? item.productId ?? '' : '');
  return <>{product.data?.name || label}</>;
}

function OrderActions({ order }: { order: SalesOrder }) {
  const actor = useAuthStore(s=>s.userId);
  const canReview = useAuthStore(s=>s.hasPermission('invoices:void'));
  const canChange = useAuthStore(s => s.hasPermission('quotes:update'));
  const canApprove = useAuthStore(s => s.hasPermission('quotes:approve'));
  const { progress, command } = useOrderLifecycle(order.id);
  const [mode, setMode] = useState<'deliver' | 'cancel' | null>(null);
  const [manifestError, setManifestError] = useState('');
  const acceptedUnits = progress.data?.fulfillments.flatMap(row => row.units ?? []) ?? [];
  const disabled = command.isPending;
  const canDeliver = ['CONFIRMED', 'FULFILLING'].includes(order.status);
  const canConfirm = ['DRAFT', 'PENDING_APPROVAL'].includes(order.status);
  const remainderOnly = order.status === 'FULFILLING' && progress.data?.percentBilled === 0 &&
    progress.data.percentDelivered > 0 && progress.data.percentDelivered < 100;
  const canCancel = canApprove && (remainderOnly || canConfirm ||
    (canDeliver && progress.data?.percentDelivered === 0 && progress.data.percentBilled === 0));
  const lines = order.lineItems.map((line, index) => {
    const key = String(line.id ?? line.lineId ?? line.productId ?? line.sku ?? ('line-' + index));
    const delivered = progress.data?.fulfillments.reduce((sum, item) =>
      ['PENDING', 'CANCELLED'].includes(item.status) ? sum : sum + Number(item.deliveredQtyByLine[key] ?? 0), 0) ?? 0;
    return { key, name: lineLabel(line, index), left: Number((Number(line.quantity ?? line.qty ?? 0) - delivered).toFixed(6)) };
  }).filter(line => line.left > 0);
  return (
    <section className="space-y-3 rounded-lg border border-outline-variant bg-surface p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Order progress</h2>
        {progress.data && <p>Delivered {progress.data.percentDelivered}% · Billed {progress.data.percentBilled}%</p>}
        {progress.isError && <p role="alert">Delivery history unavailable. <button className="underline" onClick={() => void progress.refetch()}>Retry</button></p>}
        {canChange && !mode && <div className="flex flex-wrap gap-2">
          {canConfirm && <Button disabled={disabled} onClick={() => command.mutate({ action: 'confirm' })}>Confirm order</Button>}
          {canDeliver && progress.isSuccess && lines.length > 0 &&
            <Button disabled={disabled} onClick={() => setMode('deliver')}>Record delivery</Button>}
          {order.status === 'FULFILLED' && <Button disabled={disabled} onClick={() => command.mutate({ action: 'close' })}>Close order</Button>}
          {canCancel && <Button variant="secondary" disabled={disabled} onClick={() => setMode('cancel')}>{remainderOnly ? 'Cancel remaining quantities' : 'Cancel order'}</Button>}
        </div>}
      </div>
      {order.serviceAdvances && <ServiceAdvances prework invoice={order} actor={actor} canReview={canReview}/>}
      {order.serviceEstimate && <section className="rounded border p-3">
        <h3 className="font-medium">Service billing</h3>
        {order.serviceEstimate.deskCase && <p>Desk case #{order.serviceEstimate.deskCase.number} · {order.serviceEstimate.deskCase.status}</p>}
        {order.serviceEstimate.deskCase === null && <p role="status">Desk case unavailable or restricted. Refresh to verify it before approval.</p>}
        {order.serviceEstimate.ticketId && <Link className="underline" href={'/tickets/' + order.serviceEstimate.ticketId}>Review ticket</Link>}
        {order.serviceEstimate.approvedAt ? <p>Released on {formatDate(order.serviceEstimate.approvedAt)}</p> : <>
          <p>Resolve the ticket and finish delivery. A separate approver must review the final charges.</p>
          {canApprove && (order.serviceEstimate.ticketId || order.serviceEstimate.deskCase) && order.serviceEstimate.canRelease && ['FULFILLED', 'CLOSED'].includes(order.status) &&
            <Button disabled={disabled} onClick={() => command.mutate({ action: 'release', updatedAt: order.updatedAt })}>
              Approve billing · {formatCurrency(order.total, order.currency)}
            </Button>}
        </>}
      </section>}
      {acceptedUnits.length > 0 && <details>
        <summary className="cursor-pointer font-medium">Accepted equipment ({acceptedUnits.length})</summary>
        <ul>{acceptedUnits.map(unit => <li key={unit.id} className="border-t border-outline-variant py-2">
          {unit.manufacturer} · {unit.serialNumber} · {unit.site} · {new Date(unit.acceptedAt).toLocaleDateString()}
          <p className="text-on-surface-variant">
            {unit.warrantyUntil && <>Warranty through {new Date(unit.warrantyUntil).toISOString().slice(0, 10)} · </>}
            {unit.maintenanceIntervalDays && <>Maintenance every {unit.maintenanceIntervalDays} days · </>}
            {!unit.dispatches?.length ? 'Local record' : unit.dispatches.some(job => job.status === 'RETRY')
              ? 'Desk sync pending retry' : unit.dispatches.some(job => job.status === 'PENDING') ? 'Desk sync pending' : 'Synced with Desk'}
          </p>
          {unit.retiredAt ? <p>{acceptedUnits.some(next => next.replacesUnitId === unit.id) ? 'Replaced' : 'Returned'} · {unit.retirementReason}</p>
            : canChange && canApprove && !mode && <details>
              <summary className="cursor-pointer text-primary">Return or replace {unit.serialNumber}</summary>
              <form className="my-2 grid max-w-lg gap-2" onSubmit={event => {
                event.preventDefault();
                const values = new FormData(event.currentTarget);
                command.mutate({ action: 'return', unitId: unit.id,
                  reason: String(values.get('reason')).trim(), replacementSerial: String(values.get('replacementSerial')).trim() || undefined });
              }}>
                <p>Record custody only. Issue any credit separately. Replacements keep the original coverage dates.</p>
                <label>Reason<input name="reason" required minLength={3} maxLength={250} className="block w-full rounded border bg-surface p-2" /></label>
                <label>Replacement serial (leave blank for a return)<input name="replacementSerial" maxLength={120} className="block w-full rounded border bg-surface p-2" /></label>
                <Button type="submit" disabled={disabled}>Confirm return or replacement</Button>
              </form>
            </details>}
        </li>)}</ul>
      </details>}
      {canChange && mode && (mode !== 'cancel' || canCancel) && <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const reset = () => setMode(null);
        if (mode === 'cancel') {
          command.mutate({ action: 'cancel', remainderOnly, reason: String(values.get('reason')).trim() }, { onSuccess: reset });
        } else {
          const deliveredQtyByLine = Object.fromEntries(lines.map(({ key }, i) => [key, Number(values.get('qty' + i))] as const)
            .filter(([, value]) => value > 0));
          setManifestError('');
          const units = [];
          for (const [i, line] of lines.entries()) {
            const manufacturer = String(values.get('maker' + i) ?? '').trim();
            const site = String(values.get('site' + i) ?? '').trim();
            const serials = String(values.get('serials' + i) ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            const end = String(values.get('warranty' + i) ?? '');
            const interval = Number(values.get('interval' + i));
            if (!serials.length && !manufacturer && !site && !end && !interval) continue;
            if (!manufacturer || !site || serials.length !== deliveredQtyByLine[line.key]) {
              setManifestError(line.name + ': Enter a manufacturer, site and one serial per delivered unit.');
              return;
            }
            units.push(...serials.map(serialNumber => ({ lineId: line.key, manufacturer, site, serialNumber,
              warrantyUntil: end ? end + 'T23:59:59.000Z' : undefined, maintenanceIntervalDays: interval || undefined })));
          }
          command.mutate({ action: 'deliver', deliveredQtyByLine, units: units.length ? units : undefined }, { onSuccess: reset });
        }
      }}>
        {mode === 'cancel' && remainderOnly && <div>
          <p>Keep delivered quantities and invoice only those items. This closes delivery for the order.</p>
          {lines.map(line => <p key={line.key}>{line.name} · Cancel {line.left}</p>)}
        </div>}
        {mode === 'cancel' ? <label className="block">Reason for cancellation
          <input required name="reason" pattern=".*\S.*" className="mt-1 block w-full rounded border border-outline-variant bg-surface p-2" />
        </label> : lines.map((line, i) => <fieldset key={line.key}><label className="flex max-w-xl items-center justify-between gap-3">
          <span>{line.name} · {line.left} remaining</span>
          <input type="number" min="0" max={line.left} step="any" name={'qty' + i} placeholder="0"
            className="w-28 rounded border border-outline-variant bg-surface p-2" />
        </label>
          <details className="my-2 max-w-xl">
            <summary className="cursor-pointer text-primary">Record serials for {line.name} (optional)</summary>
            <p className="my-2">Only record accepted units. Use verified service terms. Leave unconfirmed coverage blank.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              <label>Manufacturer<input name={'maker' + i} maxLength={120} className="block w-full rounded border bg-surface p-2" /></label>
              <label>Delivery site<input name={'site' + i} maxLength={240} className="block w-full rounded border bg-surface p-2" /></label>
              {canApprove && <><label>Warranty through (UTC)<input type="date" name={'warranty' + i} className="block w-full rounded border bg-surface p-2" /></label>
              <label>Maintenance interval in days<input type="number" min={1} max={3650} step={1} name={'interval' + i} className="block w-full rounded border bg-surface p-2" /></label>
              </>}
              <label className="sm:col-span-2">Serial numbers, one per line<textarea name={'serials' + i} rows={3} className="block w-full rounded border bg-surface p-2" /></label>
            </div>
          </details>
        </fieldset>)}
        {manifestError && <p role="alert" className="text-error">{manifestError}</p>}
        <div className="flex gap-2"><Button type="submit" disabled={disabled}>{mode === 'cancel' ? 'Confirm cancellation' : 'Save delivery'}</Button>
          <Button type="button" variant="secondary" disabled={disabled} onClick={() => { command.reset(); setManifestError(''); setMode(null); }}>Back</Button>
        </div>
      </form>}
      {command.error && <p role="alert" className="text-error">{command.error.message}</p>}
    </section>
  );
}

export default function OrderDetailPage(): JSX.Element {
  return <FinanceAccess permission="quotes:read" action="view orders"><AuthorizedOrderDetailPage /></FinanceAccess>;
}

function AuthorizedOrderDetailPage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const router = useRouter();
  const orderQuery = useOrder(id);
  const canInvoice = useAuthStore(s => s.hasPermission('invoices:create'));
  const createInvoice = useCreateInvoiceFromOrder();
  const [createdInvoiceId, setCreatedInvoiceId] = useState<string | null>(null);

  const order = orderQuery.data;
  const accounts = useCustomerLabels('accounts', [order?.accountId]);
  const contacts = useCustomerLabels('contacts', [order?.contactId]);
  const deal = useDeal(useReadableId('deals', order?.dealId));
  const quote = useQuote(useReadableId('quotes', order?.quoteId));
  const unavailable = 'Unavailable in your scope';
  const schedule = usePaymentSchedule('orders', order?.id ?? '');

  function handleCreateInvoice() {
    createInvoice.mutate(
      { id },
      {
        onSuccess: (invoice) => {
          setCreatedInvoiceId(invoice.id);
          router.push(`/invoices/${invoice.id}`);
        },
      }
    );
  }

  return (
    <div className="space-y-4 p-4">
      <Link href="/orders" className="inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-on-surface">
        <ArrowLeft className="h-4 w-4" /> Back to orders
      </Link>

      {orderQuery.isLoading ? (
        <CardSkeleton />
      ) : orderQuery.isError || !order ? (
        <div className="rounded-lg border border-outline-variant bg-surface p-8 text-center text-sm text-error">
          {recordUnavailable(orderQuery.error)
            ? 'This order was removed or you do not have access. Ask the owner to check sharing.'
            : 'Could not load this order.'}
        </div>
      ) : (
        <>
          <header className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-3">
                <RecordTab title={order.name} />
                <h1 className="text-xl font-semibold text-on-surface">{order.name}</h1>
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLES[order.status] ?? ''}`}>
                  {order.status.replace('_', ' ')}
                </span>
              </div>
              <p className="mt-1 font-mono text-xs text-on-surface-variant">
                {order.orderNumber} · {formatDate(order.createdAt)}
              </p>
            </div>
            <div className="flex flex-col items-end gap-2">
              {order.invoice && <Link className="text-primary underline" href={`/invoices/${order.invoice.id}`}>Open invoice · {order.invoice.invoiceNumber}</Link>}
              {canInvoice && !order.invoice && (!order.serviceEstimate || order.serviceEstimate.approvedAt) && <Button
                variant="primary"
                onClick={handleCreateInvoice}
                disabled={createInvoice.isPending || !INVOICEABLE.has(order.status) || schedule.data !== null || schedule.isError}
                title={INVOICEABLE.has(order.status) ? undefined : 'Order must be confirmed before invoicing'}
              >
                {createInvoice.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ReceiptText className="h-4 w-4" />
                )}
                Create Invoice
              </Button>}
              {schedule.data && <span className="text-xs text-on-surface-variant">Billed by milestone</span>}
              {canInvoice && !schedule.data && !INVOICEABLE.has(order.status) && (
                <span className="text-xs text-on-surface-variant">Invoiceable once confirmed</span>
              )}
              {createdInvoiceId && (
                <Link href={`/invoices/${createdInvoiceId}`} className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
                  <FileText className="h-3.5 w-3.5" /> View invoice
                </Link>
              )}
            </div>
          </header>

          <OrderActions key={order.updatedAt} order={order} />
          <PaymentSchedulePanel key={order.id} source="orders" document={order} />

          {/* Links */}
          <section className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div className="rounded-lg border border-outline-variant p-3 text-sm">
              <p className="text-xs uppercase tracking-wide text-on-surface-variant">Account</p>
              <CustomerLabel collection="accounts" labels={accounts} id={order.accountId} />
            </div>
            {order.contactId && <div className="rounded-lg border border-outline-variant p-3 text-sm">
              <p className="text-xs uppercase tracking-wide text-on-surface-variant">Contact</p>
              <CustomerLabel collection="contacts" labels={contacts} id={order.contactId} />
            </div>}
            {[
              order.dealId ? { label: 'Deal', value: deal.data?.name || unavailable, href: `/deals/${order.dealId}` } : null,
              order.quoteId ? { label: 'Quote', value: quote.data?.quoteNumber || unavailable, href: `/quotes/${order.quoteId}` } : null,
            ]
              .filter((x): x is { label: string; value: string; href: string } => Boolean(x))
              .map((link) => (
                link.value === unavailable ? <div key={link.label} className="rounded-lg border border-outline-variant p-3 text-sm">{link.label} · {unavailable}</div> : <Link
                  key={link.label}
                  href={link.href}
                  className="rounded-lg border border-outline-variant bg-surface p-3 hover:border-outline-variant"
                >
                  <p className="text-xs uppercase tracking-wide text-on-surface-variant">{link.label}</p>
                  <p className="mt-1 truncate font-mono text-xs text-on-surface">{link.value}</p>
                </Link>
              ))}
          </section>

          {/* Line items */}
          <section className="overflow-hidden rounded-lg border border-outline-variant bg-surface">
            <div className="border-b border-outline-variant px-4 py-3">
              <h2 className="text-sm font-semibold text-on-surface">Line items</h2>
            </div>
            {order.lineItems.length === 0 ? (
              <div className="p-6 text-center text-sm text-on-surface-variant">No line items on this order.</div>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-surface-container-low text-left text-xs uppercase tracking-wide text-on-surface-variant">
                  <tr>
                    <th className="px-4 py-2">Item</th>
                    <th className="px-4 py-2 text-right">Qty</th>
                    <th className="px-4 py-2 text-right">List price</th>
                    <th className="px-4 py-2 text-right">Line discount</th>
                    <th className="px-4 py-2 text-right">Net unit price</th>
                    <th className="px-4 py-2 text-right">Net line total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {order.lineItems.map((item, i) => {
                    const pricing = orderLinePricing(item, order.currency);
                    return (
                    <tr key={item.id ?? i}>
                      <td className="px-4 py-2 text-on-surface"><ProductLabel item={item} index={i} /></td>
                      <td className="px-4 py-2 text-right text-on-surface-variant">{item.quantity ?? (item.qty != null ? String(item.qty) : '—')}</td>
                      <td className="px-4 py-2 text-right text-on-surface-variant">
                        {formatCurrency(pricing.listPrice, order.currency)}
                      </td>
                      <td className="px-4 py-2 text-right text-on-surface-variant">
                        {formatCurrency(pricing.lineDiscount, order.currency)}
                      </td>
                      <td className="px-4 py-2 text-right text-on-surface-variant">
                        {formatCurrency(pricing.netUnitPrice, order.currency)}
                      </td>
                      <td className="px-4 py-2 text-right font-medium text-on-surface">
                        {formatCurrency(pricing.netLineTotal, order.currency)}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          {/* Totals */}
          <section className="ml-auto w-full max-w-xs space-y-1 rounded-lg border border-outline-variant bg-surface p-4 text-sm">
            <Row label="Gross subtotal (before discount)" value={formatCurrency(order.subtotal, order.currency)} />
            <Row label="Line discounts" value={`- ${formatCurrency(order.discountAmount, order.currency)}`} />
            <Row label="Net order before tax" value={formatCurrency(new Decimal(order.subtotal).minus(order.discountAmount ?? 0).toString(), order.currency)} />
            <Row label="Tax on net" value={formatCurrency(order.taxAmount, order.currency)} />
            <div className="mt-2 border-t border-outline-variant pt-2">
              <Row label="Total" value={formatCurrency(order.total, order.currency)} bold />
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className={bold ? 'font-semibold text-on-surface' : 'text-on-surface-variant'}>{label}</span>
      <span className={bold ? 'text-base font-bold text-on-surface' : 'text-on-surface'}>{value}</span>
    </div>
  );
}

function orderLinePricing(item: OrderLineItem, currency: string) {
  const quantity = finiteAmount(item.quantity ?? item.qty);
  const netUnitPrice = finiteAmount(item.unitPrice);
  if (item.listPrice == null && quantity > 0) {
    const digits = currencyDigits(currency);
    const gross = new Decimal(netUnitPrice).times(quantity).toDP(digits);
    const reduction = gross.times(finiteAmount(item.discountPercent)).div(100).toDP(digits);
    const net = gross.minus(reduction);
    return { listPrice: netUnitPrice, lineDiscount: reduction.toNumber(),
      netUnitPrice: net.div(quantity).toNumber(), netLineTotal: net.toNumber() };
  }
  const listPrice = item.listPrice == null ? netUnitPrice : finiteAmount(item.listPrice);
  const explicitDiscount = Number(item.discountAmount);
  const lineDiscount = Number.isFinite(explicitDiscount)
    ? explicitDiscount * quantity
    : Math.max(0, listPrice - netUnitPrice) * quantity;
  const explicitTotal = Number(item.total);
  return {
    listPrice,
    lineDiscount,
    netUnitPrice,
    netLineTotal: Number.isFinite(explicitTotal) ? explicitTotal : netUnitPrice * quantity,
  };
}

function finiteAmount(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}
