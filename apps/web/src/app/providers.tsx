'use client';

import { accessDenied } from '@/lib/access-denied';

import { useEffect, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { useUiStore } from '@/stores/ui.store';
import { useAuthStore } from '@/stores/auth.store';
import { connectSocket, disconnectSocket } from '@/lib/socket';
import { SessionKeeper } from '@/components/auth/session-keeper';
import { I18nProvider } from '@/i18n/provider';
import type { Messages } from '@/i18n/messages';
import { directionFor } from '@/i18n/config';
import { installCsrfFetch } from '@/lib/csrf-fetch';

installCsrfFetch();

/**
 * Top-level client providers — React Query + global toast rendering.
 * Kept intentionally small; we'll layer on Auth/Feature-flag providers as the
 * respective systems come online.
 */
export interface AppProvidersProps {
  children: ReactNode;
  /** Active locale, resolved from the NEXUS_LOCALE cookie by the root layout. */
  locale?: string;
  /** Catalog for that locale; imported server-side so no request happens here. */
  messages?: Messages;
  /** IANA timezone used by every date/number format in the tree. */
  timeZone?: string;
}

export function AppProviders({ children, locale = 'en', messages, timeZone }: AppProvidersProps) {
  // Toasts anchor to the reading-end corner: bottom-right in English,
  // bottom-left in Arabic, so they never cover the sidebar or the primary
  // action column when the layout mirrors.
  const toastPosition = directionFor(locale) === 'rtl' ? 'bottom-left' : 'bottom-right';
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            retry: (attempt, error) => attempt < 1 && !accessDenied(error),
          },
          mutations: { retry: 0 },
        },
      })
  );

  return (
    <I18nProvider locale={locale} messages={messages} timeZone={timeZone}>
      <QueryClientProvider client={queryClient}>
        <DevAuthBootstrap />
        <SessionKeeper />
        <RealtimeBridge />
        {children}
        <Toaster
          position={toastPosition}
          richColors
          closeButton
          // Sonner's rich-colors error red (#e60000 on #fff0f0) is 4.34:1 —
          // below the WCAG AA 4.5:1 minimum for small text. Darken the text.
          style={{ '--error-text': '#b91c1c' } as React.CSSProperties}
          toastOptions={{
            duration: 4000,
            classNames: {
              toast: 'font-sans text-sm',
              error: 'border-error/30',
              success: 'border-success/30',
            },
          }}
        />
        <CustomToastViewport />
      </QueryClientProvider>
    </I18nProvider>
  );
}

function DevAuthBootstrap() {
  const accessToken = useAuthStore((s) => s.accessToken);
  const userId = useAuthStore((s) => s.userId);
  const tenantId = useAuthStore((s) => s.tenantId);
  const roles = useAuthStore((s) => s.roles);
  const permissions = useAuthStore((s) => s.permissions);
  const setSession = useAuthStore((s) => s.setSession);

  useEffect(() => {
    const hasCompleteDevSession =
      accessToken === 'dev-preview-token' &&
      userId === 'dev.admin@nexus.local' &&
      tenantId === 'default' &&
      roles.includes('admin') &&
      permissions.includes('*');

    if (
      process.env.NODE_ENV !== 'development' ||
      process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS === 'false' ||
      hasCompleteDevSession
    ) {
      return;
    }

    document.cookie = 'nexus_session=dev-preview;path=/;max-age=86400;SameSite=Lax';
    setSession({
      accessToken: 'dev-preview-token',
      userId: 'dev.admin@nexus.local',
      tenantId: 'default',
      email: 'dev.admin@nexus.local',
      displayName: 'Dev Admin',
      roles: ['admin'],
      permissions: ['*'],
    });
  }, [accessToken, permissions, roles, setSession, tenantId, userId]);

  return null;
}

function RealtimeBridge() {
  const token = useAuthStore((s) => s.accessToken);
  useEffect(() => {
    if (token) connectSocket();
    return () => disconnectSocket();
  }, [token]);
  return null;
}

function CustomToastViewport() {
  const toasts = useUiStore((s) => s.toasts);
  const dismiss = useUiStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-6 right-6 z-50 flex w-80 flex-col gap-2"
    >
      {toasts.map((t) => {
        const tone =
          t.variant === 'error'
            ? 'border-error/40 bg-error-container text-on-error-container'
            : t.variant === 'success'
              ? 'border-success/40 bg-success-container text-on-success-container'
              : t.variant === 'warning'
                ? 'border-warning/40 bg-warning-container text-on-warning-container'
                : 'border-outline-variant bg-surface text-on-surface';
        return (
          <div
            key={t.id}
            className={`pointer-events-auto rounded-md border p-3 shadow-sm ${tone}`}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-sm font-semibold">{t.title}</p>
                {t.description ? (
                  <p className="mt-1 text-xs opacity-80">{t.description}</p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => dismiss(t.id)}
                className="text-xs font-semibold underline-offset-2 hover:underline"
              >
                Dismiss
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
