import Image from 'next/image';
import Link from 'next/link';
import { AlertCircle, AlertTriangle, CheckCircle2, Clock } from 'lucide-react';

import { formatCurrency, formatDate } from '@/lib/format';
import type { DecisionOutcome } from '@/lib/portal-decision';

import { AcceptQuoteForm } from './accept-confirm';

interface PortalContext {
  entityType: string;
  entityData: Record<string, unknown> | null;
  branding: { logoUrl?: string | null; primaryColor?: string; companyName?: string | null };
}

type PortalFetch =
  | { kind: 'ok'; ctx: PortalContext }
  | { kind: 'missing' }
  | { kind: 'unavailable' };

/**
 * Three answers, not two. An outage and a dead link both used to arrive here as
 * "no context", so the page told a customer their link had expired while the
 * service was simply down. They are different facts and now read differently.
 */
async function getContext(token: string): Promise<PortalFetch> {
  const base = process.env.NEXT_PUBLIC_PORTAL_URL ?? 'http://localhost:3022';
  try {
    const res = await fetch(`${base}/portal/${token}`, { cache: 'no-store' });
    if (res.status === 404) return { kind: 'missing' };
    if (!res.ok) return { kind: 'unavailable' };
    const body = (await res.json()) as { data?: PortalContext };
    return body.data ? { kind: 'ok', ctx: body.data } : { kind: 'missing' };
  } catch {
    return { kind: 'unavailable' };
  }
}

/**
 * The language this page's copy is written in. Direction and formatting both
 * follow it, so an Arabic visitor gets an English page that reads and formats as
 * English, rather than an English page in an RTL container where bidi moved each
 * sentence's trailing punctuation to the visual start of the line and the date
 * came out as an Arabic month inside an English sentence. When the copy is
 * translated this becomes the visitor's locale and the scoping on <main> goes.
 */
const COPY_LOCALE = 'en';

export default async function PortalPage({
  params,
  searchParams,
}: {
  params: { token: string };
  searchParams?: { decision?: string };
}) {
  const fetched = await getContext(params.token);
  /*
   * The page is scoped to left-to-right on purpose, and this is not the Arabic
   * decision. Every string here is an English literal, so an Arabic visitor got
   * an RTL document holding English sentences, and the bidi algorithm moved each
   * sentence's trailing punctuation to the visual start of the line: the confirm
   * title read "?Q-2026-0142 Accept quote". Scoping the direction to the parts
   * that are actually translated makes the current state honest. It does not make
   * the product Arabic, and it neither anticipates nor forecloses wiring the
   * catalogue. The terms block is the one place a sender can type Arabic, so it
   * carries dir="auto" and decides for itself.
   */
  if (fetched.kind !== 'ok') {
    const missing = fetched.kind === 'missing';
    return (
      <main dir="ltr" className="mx-auto max-w-2xl space-y-4 p-8">
        <h1 className="text-2xl font-semibold">
          {missing ? 'This link is no longer active' : 'We could not load this quote'}
        </h1>
        <p className="text-on-surface-variant">
          {missing
            ? searchParams?.decision === 'expired'
              ? 'Your decision was not recorded. The link had expired or been withdrawn before it reached us. Reply to the email that brought you here and ask for a new link.'
              : 'It may have expired or been withdrawn. Reply to the email that brought you here and ask for a new link.'
            : 'The quote service did not answer, so this page cannot show whether a decision was recorded. Reload before you try again.'}
        </p>
        {/* A dead link can only point back at the message it arrived in. An
            outage can point at itself, so it gets the control the sentence asks
            for instead of telling the customer to do something the page has no
            way to do. */}
        {missing ? null : (
          <a
            href={`/portal/${params.token}`}
            className="inline-flex items-center rounded-md border border-outline-variant px-4 py-2 text-sm font-medium"
          >
            Reload this page
          </a>
        )}
      </main>
    );
  }
  const ctx = fetched.ctx;
  const quote = ctx.entityData ?? {};
  const lines = Array.isArray(quote.lineItems) ? (quote.lineItems as Array<Record<string, unknown>>) : [];
  // The quote row carries its own currency (finance-service, default USD) and the
  // portal context already hands it over inside entityData; the page used to drop
  // it and print every figure as dollars, while the PDF the same customer
  // downloads was rendered in the right currency. A quote with no currency shows a
  // bare number rather than a wrong symbol: formatCurrency falls back to USD only
  // when the argument is undefined, so an empty string is passed deliberately.
  const currency = typeof quote.currency === 'string' ? quote.currency : '';
  const money = (value: number) => formatCurrency(value, currency, COPY_LOCALE);
  const color = ctx.branding.primaryColor ?? '#3B82F6';
  const company = ctx.branding.companyName ?? 'Nexus';
  const status = String(quote.status ?? '').toUpperCase();
  // A decided quote has nothing left to click. Leaving Accept on an accepted
  // quote invites a second decision on a record that already has one.
  const decided = ['ACCEPTED', 'CONVERTED', 'REJECTED', 'EXPIRED', 'VOID'].includes(status);

  return (
    <main dir="ltr" className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="rounded-lg border border-outline-variant bg-surface p-5" style={{ borderTop: `6px solid ${color}` }}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm text-on-surface-variant">{ctx.branding.companyName ?? 'Nexus'}</p>
            <h1 className="text-2xl font-semibold">
              Quote <bdi className="whitespace-nowrap">{String(quote.quoteNumber ?? '')}</bdi>
            </h1>
            <p className="text-sm text-on-surface-variant">
              Valid until {formatDate(String(quote.validUntil ?? ''), COPY_LOCALE)} · {String(quote.status ?? '')}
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

      <DecisionNotice
        outcome={searchParams?.decision}
        company={company}
        reloadHref={`/portal/${params.token}`}
      />

      {/*
        Two renderings of the same lines. At 390 six columns inside an
        overflow-hidden card lost the last two entirely and ran the currency
        amounts together, so a customer confirming a quote could not read the
        figures they were confirming. Below sm each line is a block: the product
        on its own line, then the five figures as labelled pairs.
      */}
      <section className="hidden overflow-hidden rounded-lg border border-outline-variant bg-surface sm:block">
        <table className="w-full text-sm">
          <thead className="bg-surface-container-low text-start text-xs uppercase text-on-surface-variant">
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
              <th className="px-3 py-2 text-end">Qty</th>
              <th className="px-3 py-2 text-end">List price</th>
              <th className="px-3 py-2 text-end">Line discount</th>
              <th className="px-3 py-2 text-end">Net unit price</th>
              <th className="px-3 py-2 text-end">Net line total</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, idx) => {
              const pricing = portalLinePricing(line);
              return (
                <tr key={idx} className="border-t">
                  <td className="px-3 py-2">{String(line.productName ?? line.name ?? 'Line item')}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{pricing.quantity}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{money(pricing.listPrice)}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{money(pricing.lineDiscount)}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{money(pricing.netUnitPrice)}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{money(pricing.netLineTotal)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="rounded-lg border border-outline-variant bg-surface sm:hidden">
        <ul className="divide-y divide-outline-variant">
          {lines.map((line, idx) => {
            const pricing = portalLinePricing(line);
            return (
              <li key={idx} className="space-y-2 p-4">
                <p className="text-sm font-medium">
                  {String(line.productName ?? line.name ?? 'Line item')}
                </p>
                <dl className="space-y-1 text-xs">
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Qty</dt>
                    <dd className="tabular-nums">{pricing.quantity}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">List price</dt>
                    <dd className="tabular-nums">{money(pricing.listPrice)}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Line discount</dt>
                    <dd className="tabular-nums">{money(pricing.lineDiscount)}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Net unit price</dt>
                    <dd className="tabular-nums">{money(pricing.netUnitPrice)}</dd>
                  </div>
                </dl>
                <div className="flex justify-between gap-3 border-t border-outline-variant pt-2 text-sm">
                  <span className="text-on-surface-variant">Net line total</span>
                  <span className="font-semibold tabular-nums">{money(pricing.netLineTotal)}</span>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="grid gap-3 rounded-lg border border-outline-variant bg-surface p-4 sm:grid-cols-4">
        <Metric label="Gross subtotal (before discount)" value={money(Number(quote.subtotal ?? 0))} />
        <Metric label="Line discounts" value={money(Number(quote.discountAmount ?? quote.discountTotal ?? 0))} />
        <Metric label="Tax on net" value={money(Number(quote.taxAmount ?? quote.taxTotal ?? 0))} />
        <Metric label="Grand total" value={money(Number(quote.total ?? 0))} />
      </section>

      {/*
        Same-origin on purpose. These forms used to post at the portal service's
        own origin, which answered with JSON: the decision was recorded and the
        customer was left staring at an API response. They now post to route
        handlers in this app that make the call server-side and redirect back
        here with the outcome, so the customer stays on a page they can read.
      */}
      {/*
        The terms come before the buttons, not after them. They used to sit below
        the action row, so a customer could accept a five-figure commitment
        without ever reaching the sentences that govern it.
      */}
      {quote.terms ? (
        <section className="rounded-lg border border-outline-variant bg-surface p-4 text-sm text-on-surface-variant">
          <h2 className="font-semibold text-on-surface">Terms & Conditions</h2>
          <p dir="auto" className="mt-2 whitespace-pre-wrap">{String(quote.terms)}</p>
        </section>
      ) : null}

      <section className="flex flex-wrap items-center gap-2">
        {decided ? (
          <p className="text-sm text-on-surface-variant">
            {status === 'CONVERTED'
              ? 'This quote became an order. No further action is needed on this link.'
              : `This quote is ${status.toLowerCase()}. No further action is needed on this link.`}
          </p>
        ) : (
          <>
            <AcceptQuoteForm
              token={params.token}
              quoteNumber={String(quote.quoteNumber ?? '')}
              grandTotal={money(Number(quote.total ?? 0))}
              terms={quote.terms ? String(quote.terms) : null}
            />
            <form action={`/portal/${params.token}/reject`} method="post">
              <button type="submit" className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium">
                Reject Quote
              </button>
            </form>
          </>
        )}
        <Link className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium" href={`${process.env.NEXT_PUBLIC_PORTAL_URL ?? 'http://localhost:3022'}/portal/${params.token}/download`}>
          Download PDF
        </Link>
      </section>
    </main>
  );
}

interface Notice {
  title: string;
  body: string;
  tone: string;
  Icon: typeof CheckCircle2;
  /** The notice asks the customer to reload, so it carries the control to do it. */
  reload?: boolean;
}

/**
 * One sentence per outcome, each one naming what happened and whether anything
 * is left to do. "Already accepted" and "this link expired" are different
 * facts and the customer is told which one they are looking at.
 */
function noticeFor(outcome: string | undefined, company: string): Notice | null {
  switch (outcome as DecisionOutcome | undefined) {
    case 'accepted':
      return {
        title: 'Quote accepted',
        body: `${company} has your acceptance. This page now shows the quote as accepted.`,
        tone: 'text-success',
        Icon: CheckCircle2,
      };
    case 'accepted-unconfirmed':
      return {
        title: 'Acceptance recorded, status not updated yet',
        body: `${company} has your acceptance. The quote's status has not changed yet, so it may still read as sent. Nothing else is needed from you.`,
        tone: 'text-warning',
        Icon: AlertTriangle,
      };
    case 'rejected':
      return {
        title: 'Quote rejected',
        body: `${company} has your decision. This page now shows the quote as rejected.`,
        tone: 'text-on-surface-variant',
        Icon: CheckCircle2,
      };
    case 'rejected-unconfirmed':
      return {
        title: 'Decision recorded, status not updated yet',
        body: `${company} has your rejection. The quote's status has not changed yet.`,
        tone: 'text-warning',
        Icon: AlertTriangle,
      };
    case 'already-accepted':
      return {
        title: 'Already accepted',
        body: 'This quote was accepted on this link already, so nothing changed.',
        tone: 'text-on-surface-variant',
        Icon: Clock,
      };
    case 'already-rejected':
      return {
        title: 'Already rejected',
        body: 'This quote was rejected on this link already, so nothing changed.',
        tone: 'text-on-surface-variant',
        Icon: Clock,
      };
    case 'already-decided':
      return {
        title: 'Already decided',
        body: 'This quote has a decision on this link already, so nothing changed.',
        tone: 'text-on-surface-variant',
        Icon: Clock,
      };
    case 'expired':
      return {
        title: 'This link is no longer active',
        body: 'It may have expired or been withdrawn, and nothing was recorded. Reply to the email that brought you here and ask for a new link.',
        tone: 'text-warning',
        Icon: Clock,
      };
    case 'unavailable':
      return {
        title: 'We could not confirm your decision',
        body: 'The quote service did not answer. Reload this page before trying again, so the same decision is not sent twice.',
        tone: 'text-error',
        Icon: AlertCircle,
        reload: true,
      };
    case 'failed':
      return {
        title: 'That did not go through',
        body: 'Nothing was recorded. Try again, or reply to the person who sent you this quote.',
        tone: 'text-error',
        Icon: AlertCircle,
      };
    default:
      return null;
  }
}

function DecisionNotice({
  outcome,
  company,
  reloadHref,
}: {
  outcome?: string;
  company: string;
  reloadHref: string;
}) {
  const notice = noticeFor(outcome, company);
  if (!notice) return null;
  const { title, body, tone, Icon, reload } = notice;
  return (
    <section
      role="status"
      aria-live="polite"
      className="flex items-start gap-3 rounded-lg border border-outline-variant bg-surface-container-low p-4"
    >
      <Icon className={`mt-0.5 h-5 w-5 shrink-0 ${tone}`} aria-hidden="true" />
      <div className="space-y-2">
        <p className="text-sm font-semibold text-on-surface">{title}</p>
        <p className="text-sm text-on-surface-variant">{body}</p>
        {reload ? (
          <a
            href={reloadHref}
            className="inline-flex items-center rounded-md border border-outline-variant px-3 py-1.5 text-sm font-medium text-on-surface"
          >
            Reload this page
          </a>
        ) : null}
      </div>
    </section>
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
    ? explicitDiscount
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
      <p className="text-lg font-semibold">
        <bdi>{value}</bdi>
      </p>
    </div>
  );
}
