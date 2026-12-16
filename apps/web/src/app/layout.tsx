import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { DM_Sans, IBM_Plex_Sans } from 'next/font/google';
import { getLocale } from 'next-intl/server';
import { AppProviders } from './providers';
import { CookieConsent } from '@/components/consent/cookie-consent';
import './globals.css';

const bodyFont = IBM_Plex_Sans({
  weight: ['400', '500', '600', '700'],
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-family',
});

const displayFont = DM_Sans({ subsets: ['latin'], display: 'swap', variable: '--font-heading' });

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
  const dir = locale === 'ar' ? 'rtl' : 'ltr';

  return (
    <html lang={locale} dir={dir} className={[bodyFont.variable, displayFont.variable].join(' ')}>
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
        <AppProviders>{children}</AppProviders>
        <CookieConsent />
      </body>
    </html>
  );
}
