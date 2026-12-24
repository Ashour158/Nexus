import type { ReactNode } from 'react';
import { getLocale } from 'next-intl/server';
import { AnalyticsProvider } from '@/components/analytics-provider';
import { ErrorBoundary } from '@/components/error-boundary';
import { HydrationGate } from '@/components/hydration-gate';
import { AppShell } from '@/components/layout/app-shell';
import { MaintenanceBanner } from '@/components/maintenance-banner';
import { UnconfiguredSharingBanner } from '@/components/unconfigured-sharing-banner';

export default async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  // HydrationGate defers the authenticated shell until the persisted auth store
  // rehydrates on the client, so permission-gated pages don't mismatch between
  // the empty server store and the populated client store (React #418/#422).
  const locale = await getLocale();
  return (
    <HydrationGate>
      <AppShell locale={locale}>
        {locale.startsWith('ar') && (
          <p lang="ar" dir="rtl" className="border-b border-outline-variant bg-surface-container-low px-5 py-2 text-sm text-on-surface">
            الترجمة العربية جزئية. قد تظهر بعض النماذج والصفحات والإعدادات باللغة الإنجليزية.
          </p>
        )}
        <MaintenanceBanner />
        <UnconfiguredSharingBanner />
        <AnalyticsProvider>
          <ErrorBoundary>{children}</ErrorBoundary>
        </AnalyticsProvider>
      </AppShell>
    </HydrationGate>
  );
}
