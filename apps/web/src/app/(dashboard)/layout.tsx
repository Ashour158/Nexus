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
  return (
    <HydrationGate>
      <AppShell locale={await getLocale()}>
        <MaintenanceBanner />
        <UnconfiguredSharingBanner />
        <AnalyticsProvider>
          <ErrorBoundary>{children}</ErrorBoundary>
        </AnalyticsProvider>
      </AppShell>
    </HydrationGate>
  );
}
