import { redirect } from 'next/navigation';

/**
 * Legacy `/reports/builder` path — superseded by the full ad-hoc BI Report Builder
 * at `/analytics/reports/builder`. Preserves any `?schedule=` query param.
 */
export default function LegacyReportBuilderRedirect({
  searchParams,
}: {
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  const schedule = typeof searchParams?.schedule === 'string' ? searchParams.schedule : undefined;
  const target = schedule
    ? `/analytics/reports/builder?schedule=${encodeURIComponent(schedule)}`
    : '/analytics/reports/builder';
  redirect(target);
}
