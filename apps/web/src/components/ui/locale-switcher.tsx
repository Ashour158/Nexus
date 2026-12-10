'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { LOCALE_COOKIE, directionFor, resolveLocale, type Locale } from '@/i18n/config';
import { useI18n } from '@/i18n/provider';

/**
 * Language switch.
 *
 * Both options are always visible rather than behind a menu, because switching
 * to Arabic is the first thing an Arabic-speaking user looks for. Each option is
 * labelled in its own language and carries `lang` so a screen reader pronounces
 * it correctly, and `aria-pressed` states which one is active.
 *
 * Switching writes the cookie, updates `<html lang|dir>` immediately (so the
 * mirror happens before the network round-trip), then refreshes the server tree
 * so server components render with the new catalog. No full page reload, so no
 * lost form state.
 */
const LABELS: Record<Locale, { label: string; short: string }> = {
  en: { label: 'English', short: 'EN' },
  ar: { label: 'العربية', short: 'ع' },
};

export function LocaleSwitcher({ currentLocale }: { currentLocale?: string }) {
  const [isPending, startTransition] = useTransition();
  const router = useRouter();
  const { locale: activeLocale } = useI18n();
  const active = resolveLocale(currentLocale ?? activeLocale);

  function switchLocale(locale: Locale) {
    if (locale === active) return;

    document.cookie = `${LOCALE_COOKIE}=${locale};path=/;max-age=31536000;samesite=lax`;
    // Mirror the direction before the refresh so the layout does not flash.
    document.documentElement.lang = locale;
    document.documentElement.dir = directionFor(locale);

    startTransition(() => {
      try {
        // Re-renders the server tree with the new catalog, so server components
        // pick up the Arabic copy without a full reload (and without losing form
        // state). Outside an app-router context — an isolated render, a unit
        // test — there is nothing to refresh and the cookie has already done the
        // work, so a missing router is not an error.
        router.refresh();
      } catch {
        /* no app-router context */
      }
    });
  }

  return (
    <div className="flex items-center gap-1" role="group" aria-label="Language / اللغة">
      {(Object.keys(LABELS) as Locale[]).map((code) => {
        const isActive = code === active;
        return (
          <button
            key={code}
            type="button"
            lang={code}
            onClick={() => switchLocale(code)}
            disabled={isPending}
            aria-pressed={isActive}
            title={LABELS[code].label}
            className={`rounded px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 focus-visible:ring-offset-surface ${
              isActive
                ? 'bg-primary-container text-on-primary-container'
                : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
            }`}
          >
            {LABELS[code].short}
          </button>
        );
      })}
    </div>
  );
}
