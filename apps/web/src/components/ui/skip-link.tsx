'use client';

import { useT } from '@/i18n/provider';

/**
 * Keyboard users land here first: the first Tab focuses this link, and Enter
 * jumps past the ~70-item sidebar to the page's `<main>`. Visually hidden until
 * focused (WCAG 2.4.1 Bypass Blocks).
 */
export function SkipLink({ targetId = 'main-content' }: { targetId?: string }) {
  const t = useT();
  return (
    <a
      href={`#${targetId}`}
      className="sr-only focus:not-sr-only focus:fixed focus:start-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-on-primary focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-on-primary"
    >
      {t('a11y.skipToContent', undefined, 'Skip to main content')}
    </a>
  );
}
