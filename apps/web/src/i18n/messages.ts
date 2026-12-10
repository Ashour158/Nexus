import en from '../../messages/en.json';
import ar from '../../messages/ar.json';
import { defaultLocale, type Locale } from './config';

/**
 * Message catalogs, imported statically.
 *
 * Static imports (rather than `import(\`../../messages/${locale}.json\`)`) keep
 * the catalogs in the build graph, so a missing or renamed catalog is a build
 * error instead of a runtime 500 on the first Arabic request.
 */
export type Messages = Record<string, unknown>;

export const MESSAGES: Record<Locale, Messages> = {
  en: en as Messages,
  ar: ar as Messages,
};

export function messagesFor(locale: string): Messages {
  return MESSAGES[(locale as Locale) in MESSAGES ? (locale as Locale) : defaultLocale];
}

/** Walks a dotted key ("common.save") through a catalog. */
export function lookupMessage(
  messages: Messages,
  key: string
): string | undefined {
  let node: unknown = messages;
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/** Minimal ICU-free interpolation for the no-provider fallback path. */
export function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match
  );
}
