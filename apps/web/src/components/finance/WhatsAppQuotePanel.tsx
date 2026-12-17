'use client';

import { useState } from 'react';
import { MessageCircle } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { WhatsAppComposer } from './WhatsAppComposer';
import { formatCurrency } from '@/lib/format';

export interface WhatsAppQuotePanelProps {
  quoteId: string;
  quoteNumber: string;
  quoteName: string;
  total: number;
  totalExact?: string;
  currency: string;
  portalUrl?: string;
  onGeneratePortalLink?: () => Promise<string | undefined>;
}

/** Quote delivery always follows the consent and message window of this recipient. */
export function WhatsAppQuotePanel({
  quoteId,
  quoteNumber,
  quoteName,
  total,
  totalExact,
  currency,
  portalUrl,
  onGeneratePortalLink,
}: WhatsAppQuotePanelProps) {
  const [phone, setPhone] = useState('');
  const to = phone.replace(/[\s().-]/g, '');

  async function resolveLink(): Promise<string | undefined> {
    if (portalUrl) return portalUrl;
    if (onGeneratePortalLink) return onGeneratePortalLink();
    return undefined;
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

      <div className="grid gap-3">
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
        {/^\+[1-9]\d{7,14}$/.test(to) && (
          <WhatsAppComposer
            to={to}
            quote={{ id: quoteId, number: quoteNumber, total: totalExact ?? String(total), currency }}
            initialText={`Hello, please review Quote ${quoteNumber} (${quoteName}) for ${formatCurrency(total, currency)}.`}
            resolveLink={portalUrl || onGeneratePortalLink ? resolveLink : undefined}
          />
        )}
      </div>
    </section>
  );
}
