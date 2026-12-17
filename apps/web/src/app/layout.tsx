import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { getLocale } from 'next-intl/server';
import { cookies } from 'next/headers';
import { directionFor, TIMEZONE_COOKIE, defaultTimeZone } from '@/i18n/config';
import { messagesFor } from '@/i18n/messages';
import { AppProviders } from './providers';
import { CookieConsent } from '@/components/consent/cookie-consent';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-sans/700.css';
import '@fontsource-variable/dm-sans/wght.css';
import './globals.css';

export const metadata: Metadata = {
  title: 'Nexus CRM',
  description: 'Enterprise revenue platform — Nexus CRM',
  manifest: '/manifest.webmanifest',
  icons: {
    icon: '/favicon.svg',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'Nexus CRM',
  },
  // CSP is now enforced via HTTP response headers (fastify-helmet) for stronger protection
  // Meta-tag CSP is redundant and can be bypassed in some scenarios
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#1c312e',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = await getLocale();
  // Direction is derived from the locale in one place (i18n/config), never
  // hardcoded here, so adding a locale cannot leave `dir` behind.
  const dir = directionFor(locale);
  const cookieStore = await cookies();
  const timeZone = cookieStore.get(TIMEZONE_COOKIE)?.value || defaultTimeZone;
  const messages = messagesFor(locale);

  return (
    <html lang={locale} dir={dir}>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `
              /* Apply the user's saved theme before first paint to avoid a
                 light-to-dark flash. Dark mode activates on explicit choice
                 only (see DarkModeToggle). */
              try {
                if (localStorage.getItem('theme') === 'dark') {
                  document.documentElement.classList.add('dark');
                }
              } catch (e) {}
            `,
          }}
        />
        {process.env.NODE_ENV === 'production' && (
          <script
            dangerouslySetInnerHTML={{
              __html: `
                if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
                  window.addEventListener('load', function() {
                    navigator.serviceWorker.register('/sw.js', {
                      scope: '/',
                      updateViaCache: 'none'
                    }).catch(function(error) {
                      console.warn('[Nexus PWA] Service worker registration failed', error);
                    });
                  }, { once: true });
                }
              `,
            }}
          />
        )}
      </head>
      <body>
        <AppProviders locale={locale} messages={messages} timeZone={timeZone}>
          {children}
        </AppProviders>
        <CookieConsent />
      </body>
    </html>
  );
}
