'use client';

import { useInvoiceLocale } from '@/components/finance/invoice-locale';
import { useConfirm } from '@/hooks/use-confirm';
import { useEffect, useRef, useState } from 'react';
import { CreditCard, ExternalLink, FileCheck2, QrCode } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

export interface InvoiceRegionalActionsPanelProps {
  invoiceId: string;
  invoiceNumber: string;
  currency: string;
  status: string;
  enabledProviders?: string[];
  submitted?: boolean;
  outstanding?: number;
}

type PaymentLinkData = {
  provider: 'MOYASAR' | 'TAP';
  externalId: string;
  paymentUrl: string;
  amount: number;
  currency: string;
  simulated: boolean;
  status: string;
  amountMinor: number;
};

type ComplianceResultData = {
  driver: string;
  status: string;
  documentUuid?: string;
  invoiceHash?: string;
  qrCode?: string;
  warnings?: string[];
  errors?: string[];
};

/**
 * Invoice Regional Payment Link (Moyasar / Tap) & E-Invoicing Clearance Panel (v2.0 Day 4).
 */
export function InvoiceRegionalActionsPanel({
  invoiceId,
  invoiceNumber,
  currency,
  status,
  enabledProviders = [],
  submitted = false,
  outstanding,
}: InvoiceRegionalActionsPanelProps) {
  const { arabic, text } = useInvoiceLocale();
  const { confirm, ConfirmDialog } = useConfirm();
  const token = useAuthStore((s) => s.accessToken);
  const [provider, setProvider] = useState<'MOYASAR' | 'TAP'>(enabledProviders.includes('TAP') && !enabledProviders.includes('MOYASAR') ? 'TAP' : 'MOYASAR');
  const [driver, setDriver] = useState<'ZATCA_SA_V2' | 'ETA_EG_V1' | 'FTA_AE_PEPPOL'>('ZATCA_SA_V2');
  const [creatingLink, setCreatingLink] = useState(false);
  const [submittingTax, setSubmittingTax] = useState(false);
  const [paymentLink, setPaymentLink] = useState<PaymentLinkData | null>(null);
  const [compliance, setCompliance] = useState<ComplianceResultData | null>(null);

  const canSubmit = enabledProviders.includes(driver) && !submitted && status !== 'VOID';
  const canPay = (outstanding === undefined || outstanding > 0) && enabledProviders.includes(provider) && ['SENT', 'OVERDUE', 'PARTIAL'].includes(status);

  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setPaymentLink(null);
    setCreatingLink(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [token, invoiceId, currency, provider, canPay, outstanding]);

  async function generatePaymentLink() {
    if (!canPay || !token || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setPaymentLink(null);
    setCreatingLink(true);
    try {
      const res = await fetch(`/api/finance/invoices/${encodeURIComponent(invoiceId)}/payment-link`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ provider }),
        signal: request.signal,
      });
      const json = await res.json();
      if (request.signal.aborted) return;
      const link = json.data as PaymentLinkData;
      if (!res.ok || json.success !== true || link?.simulated !== false || link.status !== 'INITIATED' ||
          link.provider !== provider || link.currency !== currency || !link.externalId?.trim() ||
          !Number.isSafeInteger(link.amountMinor) || link.amountMinor <= 0 || link.amountMinor / 100 !== link.amount ||
          (outstanding !== undefined && outstanding !== link.amount)) throw new Error();
      const url = new URL(link.paymentUrl);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
      setPaymentLink({ ...link, paymentUrl: url.href });
      notify.success(arabic ? 'رابط الدفع جاهز للفاتورة ' + invoiceNumber : `${provider} payment link ready for ${invoiceNumber}`);
    } catch {
      if (!request.signal.aborted) notify.error(text('Payment link failed'), arabic
        ? 'تعذّر تأكيد رابط دفع فعلي. راجع العملية لدى المزوّد قبل إعادة المحاولة.'
        : 'No live payment link was confirmed. Check the provider before retrying.');
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setCreatingLink(false);
      }
    }
  }

  async function submitTaxClearance() {
    if (!canSubmit || !await confirm(arabic ? 'هل تريد تقديم الفاتورة ' + invoiceNumber + ' للاعتماد عبر ' + driver + '؟ قد يؤدي ذلك إلى إصدار الفاتورة وقفل التعديل.' : 'Submit ' + invoiceNumber + ' to ' + driver + ' for clearance? This can issue the invoice and lock editing.', text('Submit for clearance'))) return;
    setSubmittingTax(true);
    try {
      const res = await fetch(
        `/api/finance/invoices/${encodeURIComponent(invoiceId)}/tax-compliance`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ driver }),
        }
      );
      const json = await res.json();
      if (json.data) {
        setCompliance(json.data as ComplianceResultData);
      }
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? text('Tax clearance returned validation errors'));
      }
      notify.success(arabic ? 'قُدّمت الفاتورة ' + invoiceNumber + ' إلى ' + driver : `Invoice ${invoiceNumber} submitted to ${driver}`);
    } catch (err) {
      notify.error(text('E-Invoicing clearance failed'), err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingTax(false);
    }
  }

  return (
    <div className="grid gap-4 md:grid-cols-2">
      {ConfirmDialog}
      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <div className="mb-3 flex items-center gap-2">
          <CreditCard className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold text-on-surface">{text('MENA Payment Link (Moyasar / Tap)')}</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!canPay && <p className="w-full text-sm">{enabledProviders.includes(provider) ? text('Payment links require an issued, unpaid invoice.') : text('Payment provider disabled. Ask an administrator to verify setup.')} <a className="underline" href="/settings/health">{text('Provider status')}</a></p>}
          <label htmlFor={`pay-provider-${invoiceId}`} className="sr-only">
            {text('Payment gateway provider')}
          </label>
          <select
            id={`pay-provider-${invoiceId}`}
            value={provider}
            onChange={(e) => setProvider(e.target.value as 'MOYASAR' | 'TAP')}
            className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
          >
            <option value="MOYASAR">{text('Moyasar (Mada / Apple Pay / Cards)')}</option>
            <option value="TAP">{text('Tap Payments (GCC + Egypt)')}</option>
          </select>
          <Button
            type="button"
            disabled={!canPay || creatingLink}
            onClick={() => void generatePaymentLink()}
          >
            {creatingLink ? text('Generating...') : text('Generate Payment Link')}
          </Button>
        </div>

        {canPay && paymentLink ? (
          <div className="mt-3 rounded-lg border border-outline-variant bg-surface-container-low p-3 text-xs">
            <p className="font-semibold text-on-surface">
              {paymentLink.provider} · {paymentLink.amount} {paymentLink.currency || currency}
            </p>
            <a
              href={paymentLink.paymentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 inline-flex items-center gap-1 break-all text-primary hover:underline"
            >
              {arabic ? 'فتح صفحة الدفع الآمنة' : 'Open secure checkout'}
              <ExternalLink className="h-3 w-3 shrink-0" />
            </a>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <div className="mb-3 flex items-center gap-2">
          <FileCheck2 className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold text-on-surface">{text('Regional E-Invoicing Clearance')}</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!canSubmit && <p className="w-full text-sm">{enabledProviders.includes(driver) ? text('A void or previously submitted invoice cannot be submitted.') : text('Tax provider disabled. Ask an administrator to verify setup.')} <a className="underline" href="/settings/health">{text('Provider status')}</a></p>}
          <label htmlFor={`tax-driver-${invoiceId}`} className="sr-only">
            {text('Tax compliance driver')}
          </label>
          <select
            id={`tax-driver-${invoiceId}`}
            value={driver}
            onChange={(e) =>
              setDriver(e.target.value as 'ZATCA_SA_V2' | 'ETA_EG_V1' | 'FTA_AE_PEPPOL')
            }
            className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
          >
            <option value="ZATCA_SA_V2">{text('Saudi ZATCA Phase 2')}</option>
            <option value="ETA_EG_V1">{text('Egypt ETA v1.0')}</option>
            <option value="FTA_AE_PEPPOL">{text('UAE FTA PINT AE')}</option>
          </select>
          <Button
            type="button"
            variant="secondary"
            disabled={!canSubmit || submittingTax}
            onClick={() => void submitTaxClearance()}
          >
            {submittingTax ? text('Submitting...') : text('Submit for Clearance')}
          </Button>
        </div>

        {compliance ? (
          <div className="mt-3 space-y-1 rounded-lg border border-outline-variant bg-surface-container-low p-3 text-xs">
            <p className="font-semibold text-on-surface">
              {arabic ? 'الحالة' : 'Status'}: {text(compliance.status)} ({compliance.driver})
            </p>
            {compliance.invoiceHash ? (
              <p className="truncate font-mono text-on-surface-variant">
                {arabic ? 'بصمة الفاتورة' : 'Hash'}: {compliance.invoiceHash}
              </p>
            ) : null}
            {compliance.qrCode ? (
              <p className="flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                <QrCode className="h-3.5 w-3.5" />
                {arabic ? 'تم إنشاء رمز الاستجابة السريعة' : 'TLV QR generated'} ({compliance.qrCode.length} {arabic ? 'حرفًا' : 'chars'})
              </p>
            ) : null}
            {compliance.errors && compliance.errors.length > 0 ? (
              <p className="text-error">{compliance.errors.join('; ')}</p>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
