import { redirect } from 'next/navigation';

/**
 * Legacy `/reports/builder` path — superseded by the full ad-hoc BI Report Builder
 * at `/analytics/reports/builder`. Preserves any `?schedule=` query param.
 */
export default async function LegacyReportBuilderRedirect({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const schedule = typeof params?.schedule === 'string' ? params.schedule : undefined;
  const target = schedule
    ? `/analytics/reports/builder?schedule=${encodeURIComponent(schedule)}`
    : '/analytics/reports/builder';
  redirect(target);
}
