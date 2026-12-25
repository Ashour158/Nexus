import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

function useAnalyticsActor() {
  return useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
}

export function useWorkspaceDealAccess() {
  const actor = useAnalyticsActor();
  const eligible = useAuthStore(s => s.hasPermission('analytics:read') &&
    s.hasPermission('deals:read:all') && !s.roles.includes('READ_ONLY'));
  const access = useQuery({
    queryKey: ['analytics', 'workspace-access', actor, 'deals'],
    gcTime: 0,
    enabled: eligible,
    retry: false,
    queryFn: () => apiClients.analytics.get<{ allowed: boolean }>('/datasets', { params: { check: 'deals' } }),
  });
  if (!eligible) return 'restricted';
  if (access.isError) return 'unavailable';
  if (access.isPending) return 'checking';
  return access.data?.allowed ? 'allowed' : 'restricted';
}

export function usePipelineSummary(pipelineId?: string) {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'pipeline', 'summary', pipelineId ?? 'all', actor],
    queryFn: () =>
      apiClients.analytics.get<{
        totalDeals: number;
        baseCurrency?: string | null; fxAsOf?: string | null; excludedCount?: number;
        totalValue: number;
        avgDealSize: number;
        avgDaysInPipeline: number;
      }>('/pipeline/summary', { params: { pipelineId } }),
  });
}

export function usePipelineFunnel(from: string, to: string) {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'pipeline', 'funnel', from, to, actor],
    queryFn: () =>
      apiClients.analytics.get<
        Array<{
          stageId: string;
          stageName: string;
          count: number;
          value: number;
          conversionRate: number;
        }>
      >('/pipeline/funnel', { params: { from, to } }),
    enabled: Boolean(from && to),
  });
}

export function useRevenueSummary(year: number, quarter?: number) {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'revenue', 'summary', year, quarter ?? 'all', actor],
    queryFn: () =>
      apiClients.analytics.get<{
        baseCurrency?: string | null; fxAsOf?: string | null; excludedCount?: number; missingCurrencies?: string[];
        totalRevenue: number;
        wonAmount: number;
        wonDeals: number;
        lostDeals: number;
        winRate: number;
        winRatePct: number;
        avgSalePrice: number;
      }>('/revenue/summary', { params: { year, quarter } }),
  });
}

export function useRevenueByRep(year: number, quarter?: number) {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'revenue', 'by-rep', year, quarter ?? 'all', actor],
    queryFn: () =>
      apiClients.analytics.get<
        Array<{ ownerId: string; totalRevenue: number; wonDeals: number; winRate: number }>
      >('/revenue/by-rep', { params: { year, quarter } }),
  });
}

export function useActivitySummary() {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'activities', 'summary', actor],
    queryFn: () =>
      apiClients.analytics.get<{
        volume: number;
        completionRate: number;
        overdueRate: number;
      }>('/activities/summary'),
  });
}

export function useActivityByType(from: string, to: string) {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'activities', 'by-type', from, to, actor],
    queryFn: () =>
      apiClients.analytics.get<
        Array<{ activityType: string; count: number; completionRate: number }>
      >('/activities/by-type', { params: { from, to } }),
    enabled: Boolean(from && to),
  });
}

export function useDealVelocity(from: string, to: string) {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'pipeline', 'velocity', from, to, actor],
    queryFn: () =>
      apiClients.analytics.get<{
        avgDaysToClose: number;
        avgDaysPerStage: Record<string, number>;
      }>('/pipeline/velocity', { params: { from, to } }),
    enabled: Boolean(from && to),
  });
}

export function useForecast() {
  const actor = useAnalyticsActor();
  return useQuery({
    queryKey: ['analytics', 'forecast', 'weighted-pipeline', actor],
    queryFn: () =>
      apiClients.analytics.get<{
        baseCurrency?: string | null;
        fxAsOf?: string | null;
        excludedCount?: number;
        weightedPipeline: string;
        totalPipeline: string;
        winRatePct: number;
        winRate?: number;
        forecastByMonth: Array<{ month: string; weighted: string; total: string }>;
      }>('/forecast/weighted-pipeline'),
  });
}
