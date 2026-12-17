export function quoteUrl(token: string) {
  const base = process.env.PORTAL_SERVICE_URL || process.env.NEXT_PUBLIC_PORTAL_URL || 'http://portal-service:3022';
  return base + '/portal/' + encodeURIComponent(token);
}

export type QuoteSnapshot = Record<string, unknown> & {
  status: string; currency: string; version: number;
  lineItems: Record<string, unknown>[];
};

function amount(value: unknown) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) &&
    Number.isFinite(Number(value));
}

export function readableQuote(quote: Record<string, unknown> | null): quote is QuoteSnapshot {
  return !!quote && typeof quote.status === 'string' &&
    ['SENT', 'VIEWED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CONVERTED'].includes(quote.status) &&
    typeof quote.currency === 'string' && /^[A-Z]{3}$/.test(quote.currency) &&
    typeof quote.version === 'number' && Number.isInteger(quote.version) && quote.version > 0 &&
    amount(quote.total) && amount(quote.subtotal) && Array.isArray(quote.lineItems) &&
    quote.lineItems.length > 0 && quote.lineItems.every(line => line && amount(line.unitPrice) && amount(line.quantity));
}

export function canRespond(quote: QuoteSnapshot) {
  return ['SENT', 'VIEWED'].includes(quote.status) &&
    [quote.validUntil, quote.expiresAt].every(d => d == null || Date.parse(String(d)) > Date.now());
}
