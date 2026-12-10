'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import en from '../../messages/en.json';
import { directionFor, resolveLocale, type Direction, type Locale } from './config';
import { interpolate, lookupMessage, messagesFor, type Messages } from './messages';

export type TVars = Record<string, string | number>;

/**
 * Translate a dotted key. `fallback` is returned when the key is absent from
 * every catalog — callers pass the literal English they are replacing so a
 * missing translation degrades to readable copy, never to "common.save".
 */
export type TFn = (key: string, vars?: TVars, fallback?: string) => string;

interface I18nValue {
  locale: Locale;
  dir: Direction;
  t: TFn;
}

const I18nContext = createContext<I18nValue | null>(null);

function buildTranslator(
  nextT: ((key: string, vars?: TVars) => string) | null,
  messages: Messages
): TFn {
  return (key, vars, fallback) => {
    if (nextT) {
      try {
        const resolved = nextT(key, vars);
        // next-intl returns the key itself when a message is missing (after
        // reporting through onError), so an unchanged key means "not found".
        if (typeof resolved === 'string' && resolved !== key) return resolved;
      } catch {
        // Missing key or ICU failure — fall through to the plain catalog.
      }
    }
    const template = lookupMessage(messages, key);
    if (template !== undefined) return interpolate(template, vars);
    if (fallback !== undefined) return interpolate(fallback, vars);
    return key;
  };
}

function Bridge({
  locale,
  messages,
  children,
}: {
  locale: Locale;
  messages: Messages;
  children: ReactNode;
}) {
  // Inside NextIntlClientProvider, so useTranslations is guaranteed a context.
  const nextT = useTranslations();

  const value = useMemo<I18nValue>(
    () => ({
      locale,
      dir: directionFor(locale),
      t: buildTranslator(
        ((key: string, vars?: TVars) => nextT(key as never, vars as never)) as (
          key: string,
          vars?: TVars
        ) => string,
        messages
      ),
    }),
    [locale, messages, nextT]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Wraps the tree in next-intl's client provider (locale + ICU messages + time
 * zone) and exposes the same locale/direction through `useT`.
 *
 * `messages` is passed down from the root layout, which reads the cookie on the
 * server, so switching locale re-renders the server tree with the new catalog.
 */
export function I18nProvider({
  locale,
  messages,
  timeZone,
  children,
}: {
  locale: string;
  messages?: Messages;
  timeZone?: string;
  children: ReactNode;
}) {
  const resolved = resolveLocale(locale);
  const catalog = messages ?? messagesFor(resolved);

  return (
    <NextIntlClientProvider
      locale={resolved}
      messages={catalog}
      timeZone={timeZone}
      onError={(error) => {
        // A missing key degrades to the English literal (see buildTranslator);
        // it must not spam the console in production.
        if (process.env.NODE_ENV !== 'production') console.warn('[i18n]', error.message);
      }}
      getMessageFallback={({ key, namespace }) => [namespace, key].filter(Boolean).join('.')}
    >
      <Bridge locale={resolved} messages={catalog}>
        {children}
      </Bridge>
    </NextIntlClientProvider>
  );
}

/**
 * Translation function for client and server components.
 *
 * Deliberately total: with no provider mounted (a component rendered in a unit
 * test, or a shared primitive used outside the dashboard shell) it resolves
 * against the English catalog instead of throwing, so i18n can be adopted
 * incrementally without breaking isolated renders.
 */
export function useT(): TFn {
  const ctx = useContext(I18nContext);
  if (ctx) return ctx.t;
  return buildTranslator(null, en as Messages);
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext);
  if (ctx) return ctx;
  return { locale: 'en', dir: 'ltr', t: buildTranslator(null, en as Messages) };
}

/** Writing direction of the active locale, for `dir`-dependent rendering. */
export function useDirection(): Direction {
  return useI18n().dir;
}
