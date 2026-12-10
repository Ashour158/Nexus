/**
 * Locale configuration — the single source of truth for which locales exist,
 * how the locale cookie is named, and which direction each locale renders in.
 *
 * The product is Arabic-first (see docs/nexus-crm-blueprint.md §5), so `ar` is
 * a first-class locale rather than a translation afterthought: it selects the
 * message catalog AND the writing direction, and `dir` is driven from here so
 * layout, icons and formatting all agree.
 */

export const locales = ['en', 'ar'] as const;
export type Locale = (typeof locales)[number];

export const defaultLocale: Locale = 'en';

/** Cookie the locale is persisted in. Read on the server in i18n/request.ts. */
export const LOCALE_COOKIE = 'NEXUS_LOCALE';

/** Cookie the tenant timezone is persisted in (IANA name, e.g. Africa/Cairo). */
export const TIMEZONE_COOKIE = 'NEXUS_TZ';

/**
 * Fallback timezone for date/number formatting when the tenant has not chosen
 * one. Kept configurable because the primary market is UTC+2/UTC+3, but a CRM
 * must never invent a timezone for a customer: set NEXUS_DEFAULT_TIMEZONE.
 */
export const defaultTimeZone = process.env.NEXUS_DEFAULT_TIMEZONE ?? 'UTC';

export type Direction = 'rtl' | 'ltr';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (locales as readonly string[]).includes(value);
}

/** Normalises anything (cookie value, `?lang=` param, bad input) to a locale. */
export function resolveLocale(value: string | null | undefined): Locale {
  if (!value) return defaultLocale;
  const base = value.split('-')[0].toLowerCase();
  return isLocale(base) ? base : defaultLocale;
}

export function isRTL(locale: string): boolean {
  return resolveLocale(locale) === 'ar';
}

export function directionFor(locale: string): Direction {
  return isRTL(locale) ? 'rtl' : 'ltr';
}

/** BCP-47 tags used for Intl date/number formatting per locale. */
export const intlLocales: Record<Locale, string> = {
  en: 'en-GB',
  ar: 'ar-EG',
};
