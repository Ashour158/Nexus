'use client';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { TableSkeleton } from '@/components/ui/skeleton';
import { SellerWorkspace } from '@/components/deals/seller-workspace';
export default function DealsPage() {
  return <Suspense fallback={<TableSkeleton rows={8} cols={6} />}><DealsRoute /></Suspense>;
}

function DealsRoute() {
  const query = useSearchParams()?.toString() ?? '';
  // Remount when a new dashboard link targets the already-open register.
  return <SellerWorkspace key={query} params={new URLSearchParams(query)} />;
}
