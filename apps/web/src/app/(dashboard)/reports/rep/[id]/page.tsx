import { SalesReport } from '../../sales-report';

export default async function RepDetailPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ period?: string }>;
}) {
  const [{ id }, { period }] = await Promise.all([params, searchParams]);
  return <SalesReport repId={id} month={period} />;
}
