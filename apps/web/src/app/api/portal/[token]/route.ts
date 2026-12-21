import { NextResponse } from 'next/server';
import { quoteUrl } from '@/lib/portal-quote';

type Context = { params: Promise<{ token: string }> };

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const text = (value: unknown, max: number) =>
  value === undefined ? undefined : typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : null;

/**
 * The signer details an acceptance carries, or the reason a rejection carries.
 * Returns null when a supplied field is malformed, so the customer is not told a
 * decision was recorded without the evidence they entered.
 */
function decisionEvidence(body: Record<string, unknown>): Record<string, string> | null {
  const fields: Record<string, string | null | undefined> = body.action === 'accept'
    ? {
        signerName: text(body.signerName, 200),
        signerTitle: text(body.signerTitle, 200),
        signedAt: body.signedAt === undefined ? undefined
          : typeof body.signedAt === 'string' && ISO_INSTANT.test(body.signedAt) && Number.isFinite(Date.parse(body.signedAt))
            ? body.signedAt : null,
      }
    : { reason: text(body.reason, 1000) };
  if (Object.values(fields).some(value => value === null)) return null;
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Record<string, string>;
}

export async function POST(req: Request, { params }: Context) {
  if (!req.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json({ success: false }, { status: 415 });
  }
  const body = await req.json().catch(() => null);
  if (!['accept', 'reject'].includes(body?.action) || !Number.isInteger(body.version) || body.version < 1) {
    return NextResponse.json({ success: false }, { status: 400 });
  }
  const evidence = decisionEvidence(body);
  if (!evidence) return NextResponse.json({ success: false }, { status: 400 });
  const res = await fetch(quoteUrl((await params).token) + '/' + body.action, {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: body.version, ...evidence }),
  }).catch(() => null);
  const payload = await res?.json().catch(() => null);
  if (!res?.ok || payload?.success !== true) {
    return NextResponse.json({ success: false }, { status: res?.status === 404 || res?.status === 409 ? res.status : 502 });
  }
  const confirmed = payload.data?.statusFlipped === true;
  return NextResponse.json({ confirmed }, { status: confirmed ? 200 : 202 });
}

export async function GET(_req: Request, { params }: Context) {
  const res = await fetch(quoteUrl((await params).token) + '/download', { cache: 'no-store' }).catch(() => null);
  if (!res?.ok || !res.headers.get('content-type')?.startsWith('application/pdf')) {
    return new Response('This PDF is unavailable. Return to the quote and try again.', { status: res?.status === 404 ? 404 : 502 });
  }
  return new Response(res.body, { headers: {
    'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="quote.pdf"', 'Cache-Control': 'private, no-store',
  } });
}
