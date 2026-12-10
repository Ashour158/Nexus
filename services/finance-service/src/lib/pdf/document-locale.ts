/**
 * Document locale.
 *
 * A document's locale decides its layout direction and its labels. It comes from
 * the request (`?locale=ar-EG`, or the browser's `Accept-Language`), then the
 * tenant default, and never from inspecting the customer's name: a name is data,
 * not a hint about which language the invoice is written in.
 */

export type TextDirection = 'ltr' | 'rtl';

/**
 * Languages written right to left. Matched on the primary subtag, so `ar-EG`,
 * `ar_SA` and `AR` all resolve the same way.
 */
const RTL_LANGUAGES = new Set([
  'ar',
  'arc',
  'ckb',
  'dv',
  'fa',
  'he',
  'iw',
  'ks',
  'ku',
  'nqo',
  'ps',
  'sd',
  'syr',
  'ug',
  'ur',
  'yi',
]);

/** `ar_EG` and `AR-eg` both become `ar-EG`. */
export function normalizeLocale(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned) return null;
  const parts = cleaned.split('-').filter(Boolean);
  if (parts.length === 0) return null;
  const [language, ...rest] = parts;
  const tag = [language.toLowerCase(), ...rest.map((p) => (p.length === 2 ? p.toUpperCase() : p))];
  return tag.join('-');
}

export function primaryLanguage(locale: string | null | undefined): string {
  const normalized = normalizeLocale(locale);
  if (!normalized) return '';
  return normalized.split('-')[0].toLowerCase();
}

export function isRtlLocale(locale: string | null | undefined): boolean {
  return RTL_LANGUAGES.has(primaryLanguage(locale));
}

export function textDirection(locale: string | null | undefined): TextDirection {
  return isRtlLocale(locale) ? 'rtl' : 'ltr';
}

/**
 * First language tag from an `Accept-Language` header, ignoring q-values. Good
 * enough for a document: the client asks for one language, not a negotiation.
 */
export function localeFromAcceptLanguage(header: string | null | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const tag = part.split(';')[0]?.trim();
    if (tag && tag !== '*') return normalizeLocale(tag);
  }
  return null;
}

export interface ResolveLocaleInput {
  /** Explicit `?locale=` on the request. */
  explicit?: string | null;
  /** The request's `Accept-Language` header. */
  acceptLanguage?: string | string[] | null;
  /** Tenant or deployment default. */
  fallback?: string | null;
}

/** Explicit wins, then the client's stated language, then the tenant default. */
export function resolveDocumentLocale(input: ResolveLocaleInput): string {
  const explicit = normalizeLocale(input.explicit);
  if (explicit) return explicit;
  const header = Array.isArray(input.acceptLanguage)
    ? input.acceptLanguage.join(',')
    : input.acceptLanguage;
  const fromHeader = localeFromAcceptLanguage(header);
  if (fromHeader) return fromHeader;
  return normalizeLocale(input.fallback) ?? 'en';
}
