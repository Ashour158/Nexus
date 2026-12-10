import { getRequestConfig } from 'next-intl/server';
import { cookies } from 'next/headers';
import { LOCALE_COOKIE, TIMEZONE_COOKIE, defaultTimeZone, resolveLocale } from './config';
import { messagesFor } from './messages';

/**
 * Server-side next-intl configuration.
 *
 * The locale comes from the NEXUS_LOCALE cookie (set by LocaleSwitcher and
 * readable on the very first request, so a returning Arabic user never sees an
 * English flash). Unknown values fall back to English rather than throwing.
 */
export default getRequestConfig(async () => {
  const cookieStore = await cookies();
  const locale = resolveLocale(cookieStore.get(LOCALE_COOKIE)?.value);
  const timeZone = cookieStore.get(TIMEZONE_COOKIE)?.value || defaultTimeZone;

  return {
    locale,
    timeZone,
    messages: messagesFor(locale),
    onError(error) {
      // A missing key must never blank a screen: log in development only.
      if (process.env.NODE_ENV !== 'production') {
        console.warn('[i18n]', error.message);
      }
    },
    getMessageFallback({ key, namespace }) {
      return [namespace, key].filter(Boolean).join('.');
    },
  };
});
