import { NexusMark } from '@/components/ui/nexus-mark';
import Image from 'next/image';
import { quoteUrl, readableQuote, canRespond } from '@/lib/portal-quote';
import { formatCurrency, formatDate } from '@/lib/format';
import { directionFor } from '@/i18n/config';
import { createHash } from 'node:crypto';
import { QuoteDecision } from './quote-decision';

/**
 * The portal's copy is English, so its direction and its formatting are English
 * too, and both are read from this one value: the `dir` attribute on the page and
 * every Intl call below.
 *
 * Scoping one without the other is the defect this replaces. The page took its
 * direction from the document, so a customer whose workspace is Arabic got an
 * English page mirrored into a right-to-left layout, with dates and money still
 * formatted for en-US.
 *
 * Making the portal render Arabic is a separate decision and is not taken here:
 * it needs the page's copy in the catalogue first. When that happens this
 * constant is the only thing that changes, and the direction and the formatting
 * follow it together.
 */
const COPY_LOCALE = 'en';
const COPY_DIR = directionFor(COPY_LOCALE);

interface PortalContext {
  entityType: string;
  decision?: 'accepted' | 'rejected' | 'superseded' | null;
  recordedAt?: string;
  receipt?: { quoteNumber: string; total: number; currency: string; sellerName: string | null };
  entityData: Record<string, unknown> | null;
  branding: { logoUrl?: string | null; primaryColor?: string; companyName?: string | null };
}

/**
 * The portal context, read server-side over the docker network from
 * portal-service:3022 — the same origin the /bff/portal rewrite targets
 * (next.config.mjs:102). A relative URL cannot be fetched from a server
 * component, and NEXT_PUBLIC_PORTAL_URL is set nowhere in the deployment, so the
 * old fallback to http://localhost:3022 resolved to the web container itself and
 * every visitor saw "Portal link unavailable".
 */
async function getContext(token: string): Promise<PortalContext | null> {
  const res = await fetch(quoteUrl(token), { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Portal unavailable');
  const body = (await res.json()) as { data?: PortalContext };
  return body.data ?? null;
}

export default async function PortalPage({ params: pendingParams }: { params: Promise<{ token: string }> }) {
  const params = await pendingParams;
  const ctx = await getContext(params.token).catch(() => undefined);
  const quote = ctx?.entityData ?? null;
  if (ctx === null) {
    return (
      <main dir={COPY_DIR} className="mx-auto max-w-2xl p-8">
        <div className="public-brand"><NexusMark /> nexus</div>
        <h1 className="text-2xl font-semibold">Portal link unavailable</h1>
        <p className="mt-2 text-on-surface-variant">This link may have expired or been revoked.</p>
      </main>
    );
  }
  const reference = 'Q-' + createHash('sha256').update(params.token).digest('hex').slice(0, 16).toUpperCase();
  if (ctx?.entityType === 'RECEIPT') {
    const closed = ctx.decision === 'superseded';
    return (
      <main dir={COPY_DIR} className="mx-auto max-w-2xl space-y-3 p-8">
        <div className="public-brand"><NexusMark /> nexus</div>
        <h1 className="text-2xl font-semibold">{closed ? 'Quote no longer available' :
          ctx.decision === 'accepted' ? 'Quote accepted' : 'Quote rejected'}</h1>
        <p>{closed ? 'This offer was superseded. No response was applied. Contact your sales representative for the current offer.' :
          'Your response is confirmed. Save this reference for your records.'}</p>
        {ctx.receipt && <div>
          <p>Quote {ctx.receipt.quoteNumber} · {ctx.receipt.currency} {ctx.receipt.total}</p>
          <p>Seller: {ctx.receipt.sellerName || 'Issuer not configured'}</p>
        </div>}
        <p>Reference {reference}{ctx.recordedAt && ' · ' + formatDate(ctx.recordedAt, COPY_LOCALE)}</p>
      </main>
    );
  }
  if (ctx?.entityType !== 'QUOTE' || !readableQuote(quote)) {
    return (
      <main dir={COPY_DIR} className="access-page">
        <section className="access-form">
          <div className="public-brand"><NexusMark /> nexus</div>
          <h1 className="text-2xl font-semibold">Quote temporarily unavailable</h1>
          <p className="mt-2 text-on-surface-variant">We couldn’t connect to the service. Try opening this link again in a moment.</p>
        </section>
      </main>
    );
  }
  const lines = quote.lineItems;
  const money = (value: number) => formatCurrency(value, quote.currency, COPY_LOCALE);
  const color = ctx.branding.primaryColor ?? '#1b5749';

  return (
    <main dir={COPY_DIR} className="mx-auto max-w-5xl space-y-3 p-3 sm:p-6">
      <header className="rounded-lg border border-outline-variant bg-surface p-5" style={{ borderTop: `4px solid ${color}` }}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm text-on-surface-variant">{ctx.branding.companyName ?? 'Nexus'}</p>
            <h1 className="text-2xl font-semibold">Quote {String(quote.quoteNumber ?? '')}</h1>
            <p className="text-sm text-on-surface-variant">
              {quote.validUntil ? 'Valid until ' + formatDate(String(quote.validUntil), COPY_LOCALE) + ' · ' : ''}{quote.currency}{!canRespond(quote) && ' · ' + quote.status}
            </p>
          </div>
          {ctx.branding.logoUrl ? (
            <Image
              src={ctx.branding.logoUrl}
              alt=""
              width={160}
              height={48}
              unoptimized
              className="h-12 max-w-40 object-contain"
            />
          ) : null}
        </div>
      </header>

      <section className="overflow-x-auto rounded-lg border border-outline-variant bg-surface">
        <table className="w-full min-w-[620px] text-sm">
          <thead className="bg-surface-container-low text-start text-xs text-on-surface-variant">
            {/*
              Labels are explicit about the basis of each column. The stored
              `unitPrice`/`total` on a quote line are POST-discount (net) values,
              while `quote.subtotal` is the PRE-discount gross. Showing net line
              values under a bare "Unit Price"/"Total" next to a gross
              "Subtotal" made the document look like it did not add up. No stored
              value or calculation is changed here — only what each number is
              called.
            */}
            <tr>
              <th className="px-3 py-2">Product</th>
              <th>Qty</th>
              <th>List price</th>
              <th>Line discount</th>
              <th>Net unit price</th>
              <th>Net line total</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, idx) => {
              const pricing = portalLinePricing(line);
              return (
                <tr key={idx} className="border-t">
                  <td className="px-3 py-2">{String(line.productName ?? line.name ?? 'Line item')}</td>
                  <td>{pricing.quantity}</td>
                  <td>{money(pricing.listPrice)}</td>
                  <td>{money(pricing.lineDiscount)}</td>
                  <td>{money(pricing.netUnitPrice)}</td>
                  <td>{money(pricing.netLineTotal)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="grid gap-3 rounded-lg border border-outline-variant bg-surface p-4 sm:grid-cols-4">
        <Metric label="Gross subtotal (before discount)" value={money(Number(quote.subtotal ?? 0))} />
        <Metric label="Line discounts" value={money(Number(quote.discountAmount ?? quote.discountTotal ?? 0))} />
        <Metric label="Tax on net" value={money(Number(quote.taxAmount ?? quote.taxTotal ?? 0))} />
        <Metric label="Grand total" value={money(Number(quote.total ?? 0))} />
      </section>

      <section className="flex flex-wrap gap-2">
        {canRespond(quote) ? (
          <QuoteDecision token={params.token} version={quote.version} reference={reference} previous={ctx.decision === 'superseded' ? null : ctx.decision} />
        ) : (
          <p className="w-full text-sm text-on-surface-variant">This quote is closed or expired and cannot receive another response.</p>
        )}
        <a className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium" href={'/api/portal/' + encodeURIComponent(params.token)} download>
          Download PDF
        </a>
      </section>

      {quote.terms ? (
        <section className="rounded-lg border border-outline-variant bg-surface p-4 text-sm text-on-surface-variant">
          <h2 className="font-semibold text-on-surface">Terms & Conditions</h2>
          <p dir="auto" className="mt-2 whitespace-pre-wrap">{String(quote.terms)}</p>
        </section>
      ) : null}
    </main>
  );
}

function finiteAmount(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

/**
 * Presentation-only derivation of the four line columns. Reads whatever the
 * quote payload actually carries and derives the rest; it NEVER recomputes or
 * overrides a stored total — `total` wins whenever it is present.
 */
function portalLinePricing(line: Record<string, unknown>) {
  const quantity = finiteAmount(line.quantity ?? 1);
  const netUnitPrice = finiteAmount(line.unitPrice);
  const discountPct = Math.min(100, Math.max(0, finiteAmount(line.discountPercent)));
  const explicitList = Number(line.listPrice);
  const listPrice = Number.isFinite(explicitList)
    ? explicitList
    : discountPct > 0 && discountPct < 100
      ? netUnitPrice / (1 - discountPct / 100)
      : netUnitPrice;
  const explicitDiscount = Number(line.discountAmount);
  const lineDiscount = Number.isFinite(explicitDiscount)
    ? explicitDiscount * quantity
    : Math.max(0, listPrice - netUnitPrice) * quantity;
  const explicitTotal = Number(line.total);
  return {
    quantity,
    listPrice,
    lineDiscount,
    netUnitPrice,
    netLineTotal: Number.isFinite(explicitTotal) ? explicitTotal : netUnitPrice * quantity,
  };
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs uppercase text-on-surface-variant">{label}</p>
      <p className="text-lg font-semibold">{value}</p>
    </div>
  );
}
