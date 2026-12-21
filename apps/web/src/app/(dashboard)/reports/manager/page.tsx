import { SalesReport } from '../sales-report';

export default async function ManagerDashboardPage({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const { period } = await searchParams;
  return <SalesReport month={period} />;
}
