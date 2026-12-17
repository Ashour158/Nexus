'use client';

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
const INVOICEABLE = new Set(['CONFIRMED', 'FULFILLING', 'FULFILLED']);

function lineLabel(item: OrderLineItem, i: number): string {
  return item.description || (item.productId ? `Product ${item.productId}` : `Line ${i + 1}`);
}

export default function OrderDetailPage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const router = useRouter();
  const orderQuery = useOrder(id);
  const canInvoice = useAuthStore(s => s.hasPermission('invoices:create'));
  const createInvoice = useCreateInvoiceFromOrder();
  const [createdInvoiceId, setCreatedInvoiceId] = useState<string | null>(null);

  const order = orderQuery.data;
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
    <main className="space-y-4 p-4">
      <Link href="/orders" className="inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-on-surface">
        <ArrowLeft className="h-4 w-4" /> Back to orders
      </Link>

      {orderQuery.isLoading ? (
        <CardSkeleton />
      ) : orderQuery.isError || !order ? (
        <div className="rounded-lg border border-outline-variant bg-surface p-8 text-center text-sm text-error">
          Could not load this order.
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
              {canInvoice && <Button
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

          <PaymentSchedulePanel key={order.id} source="orders" document={order} />

          {/* Links */}
          <section className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {[
              { label: 'Account', value: order.accountId, href: `/accounts/${order.accountId}` },
              order.dealId ? { label: 'Deal', value: order.dealId, href: `/deals/${order.dealId}` } : null,
              order.quoteId ? { label: 'Quote', value: order.quoteId, href: `/quotes/${order.quoteId}` } : null,
              order.contactId ? { label: 'Contact', value: order.contactId, href: `/contacts/${order.contactId}` } : null,
            ]
              .filter((x): x is { label: string; value: string; href: string } => Boolean(x))
              .map((link) => (
                <Link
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
                    const pricing = orderLinePricing(item);
                    return (
                    <tr key={item.id ?? i}>
                      <td className="px-4 py-2 text-on-surface">{lineLabel(item, i)}</td>
                      <td className="px-4 py-2 text-right text-on-surface-variant">{item.quantity ?? '—'}</td>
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
            <Row label="Tax on net" value={formatCurrency(order.taxAmount, order.currency)} />
            <div className="mt-2 border-t border-outline-variant pt-2">
              <Row label="Total" value={formatCurrency(order.total, order.currency)} bold />
            </div>
          </section>
        </>
      )}
    </main>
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

function orderLinePricing(item: OrderLineItem) {
  const quantity = finiteAmount(item.quantity);
  const netUnitPrice = finiteAmount(item.unitPrice);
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
