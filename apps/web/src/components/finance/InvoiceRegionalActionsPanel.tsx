'use client';

import { useConfirm } from '@/hooks/use-confirm';
import { useState } from 'react';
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
}

type PaymentLinkData = {
  provider: 'MOYASAR' | 'TAP';
  externalId: string;
  paymentUrl: string;
  amount: number;
  currency: string;
  simulated?: boolean;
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
}: InvoiceRegionalActionsPanelProps) {
  const { confirm, ConfirmDialog } = useConfirm();
  const token = useAuthStore((s) => s.accessToken);
  const [provider, setProvider] = useState<'MOYASAR' | 'TAP'>('MOYASAR');
  const [driver, setDriver] = useState<'ZATCA_SA_V2' | 'ETA_EG_V1' | 'FTA_AE_PEPPOL'>('ZATCA_SA_V2');
  const [creatingLink, setCreatingLink] = useState(false);
  const [submittingTax, setSubmittingTax] = useState(false);
  const [paymentLink, setPaymentLink] = useState<PaymentLinkData | null>(null);
  const [compliance, setCompliance] = useState<ComplianceResultData | null>(null);

  const canSubmit = enabledProviders.includes(driver) && !submitted && status !== 'VOID';
  const canPay = enabledProviders.includes(provider) && ['SENT', 'OVERDUE', 'PARTIAL'].includes(status);

  async function generatePaymentLink() {
    if (!canPay) return;
    setCreatingLink(true);
    try {
      const res = await fetch(`/api/finance/invoices/${encodeURIComponent(invoiceId)}/payment-link`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ provider }),
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to create payment link');
      }
      setPaymentLink(json.data as PaymentLinkData);
      notify.success(`${provider} payment link ready for ${invoiceNumber}`);
    } catch (err) {
      notify.error('Payment link failed', err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingLink(false);
    }
  }

  async function submitTaxClearance() {
    if (!canSubmit || !await confirm('Submit ' + invoiceNumber + ' to ' + driver + ' for clearance? This can issue the invoice and lock editing.', 'Submit for clearance')) return;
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
        throw new Error(json.error?.message ?? json.error ?? 'Tax clearance returned validation errors');
      }
      notify.success(`Invoice ${invoiceNumber} submitted to ${driver}`);
    } catch (err) {
      notify.error('E-Invoicing clearance failed', err instanceof Error ? err.message : String(err));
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
          <h3 className="text-sm font-semibold text-on-surface">MENA Payment Link (Moyasar / Tap)</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!canPay && <p className="w-full text-sm">{enabledProviders.includes(provider) ? 'Payment links require an issued, unpaid invoice.' : 'Payment provider disabled. Ask an administrator to verify setup.'} <a className="underline" href="/settings/health">Provider status</a></p>}
          <label htmlFor={`pay-provider-${invoiceId}`} className="sr-only">
            Payment gateway provider
          </label>
          <select
            id={`pay-provider-${invoiceId}`}
            value={provider}
            onChange={(e) => setProvider(e.target.value as 'MOYASAR' | 'TAP')}
            className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
          >
            <option value="MOYASAR">Moyasar (Mada / Apple Pay / Cards)</option>
            <option value="TAP">Tap Payments (GCC + Egypt)</option>
          </select>
          <Button
            type="button"
            disabled={!canPay || creatingLink}
            onClick={() => void generatePaymentLink()}
          >
            {creatingLink ? 'Generating...' : 'Generate Payment Link'}
          </Button>
        </div>

        {canPay && paymentLink ? (
          <div className="mt-3 rounded-lg border border-outline-variant bg-surface-container-low p-3 text-xs">
            <p className="font-semibold text-on-surface">
              {paymentLink.provider} · {paymentLink.amount} {paymentLink.currency || currency}
              {paymentLink.simulated ? ' (Sandbox)' : ''}
            </p>
            <a
              href={paymentLink.paymentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 inline-flex items-center gap-1 break-all text-primary hover:underline"
            >
              {paymentLink.paymentUrl}
              <ExternalLink className="h-3 w-3 shrink-0" />
            </a>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <div className="mb-3 flex items-center gap-2">
          <FileCheck2 className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold text-on-surface">Regional E-Invoicing Clearance</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!canSubmit && <p className="w-full text-sm">{enabledProviders.includes(driver) ? 'A void or previously submitted invoice cannot be submitted.' : 'Tax provider disabled. Ask an administrator to verify setup.'} <a className="underline" href="/settings/health">Provider status</a></p>}
          <label htmlFor={`tax-driver-${invoiceId}`} className="sr-only">
            Tax compliance driver
          </label>
          <select
            id={`tax-driver-${invoiceId}`}
            value={driver}
            onChange={(e) =>
              setDriver(e.target.value as 'ZATCA_SA_V2' | 'ETA_EG_V1' | 'FTA_AE_PEPPOL')
            }
            className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
          >
            <option value="ZATCA_SA_V2">Saudi ZATCA Phase 2</option>
            <option value="ETA_EG_V1">Egypt ETA v1.0</option>
            <option value="FTA_AE_PEPPOL">UAE FTA PINT AE</option>
          </select>
          <Button
            type="button"
            variant="secondary"
            disabled={!canSubmit || submittingTax}
            onClick={() => void submitTaxClearance()}
          >
            {submittingTax ? 'Submitting...' : 'Submit for Clearance'}
          </Button>
        </div>

        {compliance ? (
          <div className="mt-3 space-y-1 rounded-lg border border-outline-variant bg-surface-container-low p-3 text-xs">
            <p className="font-semibold text-on-surface">
              Status: {compliance.status} ({compliance.driver})
            </p>
            {compliance.invoiceHash ? (
              <p className="truncate font-mono text-on-surface-variant">
                Hash: {compliance.invoiceHash}
              </p>
            ) : null}
            {compliance.qrCode ? (
              <p className="flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                <QrCode className="h-3.5 w-3.5" />
                TLV QR generated ({compliance.qrCode.length} chars)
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
