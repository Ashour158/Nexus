'use client';

import { useState } from 'react';
import { ExternalLink, MessageCircle, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { BASE_URLS } from '@/lib/api-client';
import { formatCurrency } from '@/lib/format';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

export interface WhatsAppQuotePanelProps {
  quoteId: string;
  quoteNumber: string;
  quoteName: string;
  total: number;
  currency: string;
  portalUrl?: string;
  onGeneratePortalLink?: () => Promise<string | undefined>;
}

/**
 * Operational "Send Quote via WhatsApp" panel (v2.0 Day 4).
 * Sends through the tenant's connected WhatsApp Business API (`/bff/comm/whatsapp/send`)
 * when configured, and always provides a verified E.164 `wa.me` deep-link fallback.
 */
export function WhatsAppQuotePanel({
  quoteId,
  quoteNumber,
  quoteName,
  total,
  currency,
  portalUrl,
  onGeneratePortalLink,
}: WhatsAppQuotePanelProps) {
  const token = useAuthStore((s) => s.accessToken);
  const [phone, setPhone] = useState('');
  const [sending, setSending] = useState(false);
  const [customMessage, setCustomMessage] = useState(
    `Hello, please review Quote ${quoteNumber} (${quoteName}) for ${formatCurrency(total, currency)}.`
  );

  const normalizedDigits = phone.replace(/[^\d]/g, '');

  async function resolveLink(): Promise<string | undefined> {
    if (portalUrl) return portalUrl;
    if (onGeneratePortalLink) return onGeneratePortalLink();
    return undefined;
  }

  async function sendViaWaba() {
    if (!normalizedDigits || normalizedDigits.length < 8) {
      notify.error('Enter a valid recipient phone number with country code (e.g. +9665XXXXXXXX)');
      return;
    }
    setSending(true);
    try {
      const link = await resolveLink();
      const bodyText = link ? `${customMessage}\n\nReview & approve online: ${link}` : customMessage;
      const res = await fetch(`${BASE_URLS.comms}/whatsapp/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          to: `+${normalizedDigits}`,
          message: bodyText,
          entityType: 'QUOTE',
          entityId: quoteId,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(
          errBody.error?.message ??
            errBody.error ??
            `WhatsApp API returned HTTP ${res.status} — use the wa.me fallback button below`
        );
      }
      notify.success('Quote sent via WhatsApp Business');
    } catch (err) {
      notify.error(
        'WhatsApp API delivery unavailable',
        err instanceof Error ? err.message : 'Try opening WhatsApp directly'
      );
    } finally {
      setSending(false);
    }
  }

  async function openDirectWhatsApp() {
    if (!normalizedDigits || normalizedDigits.length < 8) {
      notify.error('Enter a valid recipient phone number with country code first');
      return;
    }
    const link = await resolveLink();
    const text = link ? `${customMessage}\n\nReview & approve online: ${link}` : customMessage;
    const url = `https://wa.me/${normalizedDigits}?text=${encodeURIComponent(text)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  return (
    <section
      aria-label="Send quote via WhatsApp"
      className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4"
    >
      <div className="mb-3 flex items-center gap-2">
        <MessageCircle className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
        <h3 className="text-sm font-semibold text-on-surface">Send Quote via WhatsApp</h3>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <label
            htmlFor={`wa-phone-${quoteId}`}
            className="mb-1 block text-xs font-medium text-on-surface-variant"
          >
            Recipient WhatsApp (E.164 with country code)
          </label>
          <Input
            id={`wa-phone-${quoteId}`}
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+966501234567"
          />
        </div>
        <div>
          <label
            htmlFor={`wa-msg-${quoteId}`}
            className="mb-1 block text-xs font-medium text-on-surface-variant"
          >
            Message Preview
          </label>
          <Textarea
            id={`wa-msg-${quoteId}`}
            rows={2}
            value={customMessage}
            onChange={(e) => setCustomMessage(e.target.value)}
          />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" onClick={() => void sendViaWaba()} disabled={sending}>
          <Send className="mr-1.5 h-3.5 w-3.5" />
          {sending ? 'Sending...' : 'Send via WABA'}
        </Button>
        <Button type="button" variant="secondary" onClick={() => void openDirectWhatsApp()}>
          <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
          Open in WhatsApp (wa.me)
        </Button>
      </div>
    </section>
  );
}
