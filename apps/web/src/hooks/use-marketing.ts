'use client';

import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

/**
 * React Query hooks for marketing execution: segments, journeys and attribution.
 *
 * Backend: campaign-service (`apiClients.campaigns`, base → `/api/v1`). Every
 * endpoint returns the standard `{ success, data }` envelope, which the typed
 * client unwraps, so each function receives the inner `data`.
 */

export type SegmentModule = 'lead' | 'contact' | 'account' | 'deal';
export type SegmentMatch = 'ALL' | 'ANY';
export type SegmentOperator =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'starts_with' | 'in' | 'exists' | 'is_empty';

export interface SegmentCondition {
  field: string;
  operator: SegmentOperator;
  value?: unknown;
}

export interface SegmentDefinition {
  module: SegmentModule;
  match: SegmentMatch;
  conditions: SegmentCondition[];
}

export interface Segment {
  id: string;
  name: string;
  description?: string | null;
  module: 'CONTACT' | 'ACCOUNT' | 'DEAL';
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  definition: SegmentDefinition;
  lastMemberCount: number;
  lastEvaluatedAt?: string | null;
  createdAt: string;
}

export interface SegmentMember {
  id: string;
  entityId: string;
  module: string;
  snapshot?: Record<string, unknown>;
  addedAt: string;
}

export interface SegmentPreview {
  description: string;
  candidates: number;
  matched: number;
  sample: Array<Record<string, unknown>>;
  excluded?: Array<{ name: string; reason: string }>;
}

export interface MarketingJourney {
  id: string;
  name: string;
  description?: string | null;
  campaignId: string;
  workflowJourneyId: string;
  segmentId?: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  enrolledCount: number;
  lastLaunchedAt?: string | null;
  createdAt: string;
}

export interface JourneyEnrollment {
  contactName?: string | null;
  id: string;
  entityId: string;
  enrollmentId?: string | null;
  status: string;
  error?: string | null;
  enrolledAt: string;
}

export type AttributionModel = 'first' | 'last' | 'linear';
export interface CampaignExpense {
  amount:string;
  currency:string;
  reference:string;
  incurredOn:string;
}
export interface CampaignReturn {
  cost:string;
  currency:string;
  credited:string | null;
  net:string | null;
  roiPercent:string | null;
}
export interface AttributionPortfolio {
  reconciliation?: {
    verifiedWins: number; unpricedWins: number; source: Record<string, string>;
    unallocated: Record<string, string>; outsidePortfolio: Record<string, string>;
  };
  rows: AttributionSummaryRow[];
  portfolio: { deals: number; excluded: number; byCurrency: Record<string, string> };
}

export interface AttributionSummaryRow {
  returns: CampaignReturn[];
  campaignId: string;
  campaignName: string;
  status?: string;
  deals: number;
  revenue: number | null;
  byCurrency: Record<string, string>;
  currency: string;
}

export interface CampaignAttribution {
  returns: CampaignReturn[];
  expenses: Array<CampaignExpense & { id:string; reversalReason:string | null }>;
  campaignId: string;
  campaignName: string;
  deals: number;
  revenue: number | null;
  byCurrency: Record<string, string>;
  currency: string;
  averageDeal: number | null;
  members: number;
  convertedMembers: number;
  conversionRate: number;
  attributedDeals: Array<{ dealId: string; amount: number; amountExact?:string; currency: string; contactId?: string | null; at: string }>;
}

export const marketingKeys = {
  segments: ['marketing', 'segments'] as const,
  segment: (id: string) => ['marketing', 'segments', id] as const,
  segmentMembers: (id: string) => ['marketing', 'segments', id, 'members'] as const,
  journeys: ['marketing', 'journeys'] as const,
  journey: (id: string) => ['marketing', 'journeys', id] as const,
  enrollments: (id: string) => ['marketing', 'journeys', id, 'enrollments'] as const,
  attribution: ['marketing', 'attribution'] as const,
  campaignAttribution: (id: string) => ['marketing', 'attribution', id] as const,
};

// ─── Segments ─────────────────────────────────────────────────────────────

export function useSegments() {
  return useQuery<Segment[]>({
    queryKey: marketingKeys.segments,
    queryFn: () => apiClients.campaigns.get<Segment[]>('/segments'),
    staleTime: 15_000,
  });
}

export function useSegmentMembers(id: string | null) {
  return useQuery<SegmentMember[]>({
    queryKey: id ? marketingKeys.segmentMembers(id) : ['marketing', 'segments', 'none'],
    queryFn: () => apiClients.campaigns.get<SegmentMember[]>(`/segments/${id}/members`),
    enabled: Boolean(id),
  });
}

export function useCreateSegment() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<Segment, Error, { name: string; description?: string; definition: SegmentDefinition }>({
    mutationFn: (data) => apiClients.campaigns.post<Segment>('/segments', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: marketingKeys.segments });
      notify.success(tr('Segment saved'));
    },
    onError: (err) => notify.error(tr('Could not save the segment'), explain(err)),
  });
}

export function usePreviewSegment() {
  const { tr, explain } = useMarketingCopy();
  return useMutation<SegmentPreview, Error, SegmentDefinition>({
    mutationFn: (definition) => apiClients.campaigns.post<SegmentPreview>('/segments/preview', definition),
    onError: (err) => notify.error(tr('Could not preview the segment'), explain(err)),
  });
}

export function useEvaluateSegment() {
  const { tr, explain, locale } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<
    { evaluationId: string; candidates: number; matched: number; added: number; removed: number; description: string },
    Error,
    string
  >({
    mutationFn: (id) => apiClients.campaigns.post(`/segments/${id}/evaluate`, {}),
    onSuccess: (result, id) => {
      qc.invalidateQueries({ queryKey: marketingKeys.segments });
      qc.invalidateQueries({ queryKey: marketingKeys.segmentMembers(id) });
      notify.success(locale === 'ar' ? `طابَق ${result.matched} من ${result.candidates} سجلًا` : `Segment evaluated: ${result.matched} of ${result.candidates} records matched`);
    },
    onError: (err) => notify.error(tr('Could not evaluate the segment'), explain(err)),
  });
}

// ─── Journeys ─────────────────────────────────────────────────────────────

export function useJourneys() {
  return useQuery<MarketingJourney[]>({
    queryKey: marketingKeys.journeys,
    queryFn: () => apiClients.campaigns.get<MarketingJourney[]>('/marketing/journeys'),
    staleTime: 15_000,
  });
}

export function useJourneyEnrollments(id: string | null) {
  return useQuery<JourneyEnrollment[]>({
    queryKey: id ? marketingKeys.enrollments(id) : ['marketing', 'journeys', 'none'],
    queryFn: () => apiClients.campaigns.get<JourneyEnrollment[]>(`/marketing/journeys/${id}/enrollments`),
    enabled: Boolean(id),
  });
}

export function useCreateJourney() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<
    MarketingJourney,
    Error,
    { name: string; campaignId: string; workflowJourneyId: string; segmentId?: string; description?: string }
  >({
    mutationFn: (data) => apiClients.campaigns.post<MarketingJourney>('/marketing/journeys', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: marketingKeys.journeys });
      notify.success(tr('Journey created'));
    },
    onError: (err) => notify.error(tr('Could not create the journey'), explain(err)),
  });
}

export function useLaunchJourney() {
  const { tr, explain, locale } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<{ enrolled: number; failed: number; audience: number; unchanged?: number }, Error, {id:string; evaluatedAt:string}>({
    mutationFn: ({id,evaluatedAt}) => apiClients.campaigns.post(`/marketing/journeys/${id}/launch`, { evaluatedAt }),
    onSuccess: (result, {id}) => {
      qc.invalidateQueries({ queryKey: marketingKeys.journeys });
      qc.invalidateQueries({ queryKey: marketingKeys.enrollments(id) });
      if (result.unchanged || result.failed) {
        notify.success(locale === 'ar'
          ? `جديد: ${result.enrolled} · موجود مسبقًا: ${result.unchanged ?? 0} · تعذّر: ${result.failed}`
          : `New: ${result.enrolled} · Already enrolled: ${result.unchanged ?? 0} · Refused: ${result.failed}`);
        return;
      }
      notify.success(locale === 'ar' ? `تم تسجيل ${result.enrolled} من ${result.audience} شخصًا` : `Enrolled ${result.enrolled} of ${result.audience} people`);
    },
    onError: (err) => notify.error(tr('Could not launch the journey'), explain(err)),
  });
}

export function useRefreshJourney() {
  const { tr, explain, locale } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<{ updated: number; total: number; engineTotal?: number }, Error, string>({
    mutationFn: (id) => apiClients.campaigns.post(`/marketing/journeys/${id}/refresh`, {}),
    onSuccess: (result, id) => {
      qc.invalidateQueries({ queryKey: marketingKeys.enrollments(id) });
      notify.success(locale === 'ar' ? `تم تحديث ${result.updated} من ${result.total} تسجيلًا` : `Updated ${result.updated} of ${result.total} enrollments from the engine`);
    },
    onError: (err) => notify.error(tr('Could not refresh from the engine'), explain(err)),
  });
}

// ─── Attribution ──────────────────────────────────────────────────────────

function useAttributionScope() {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const permissions = useAuthStore(s => s.permissions);
  return [tenant, user, permissions];
}

export function useAttributionSummary(model: AttributionModel) {
  const scope = useAttributionScope();
  return useQuery<AttributionPortfolio>({
    queryKey: [...marketingKeys.attribution, 'portfolio', model, ...scope],
    queryFn: () => apiClients.campaigns.get<AttributionPortfolio>('/attribution/summary?view=portfolio&model=' + model),
    staleTime: 15_000,
  });
}

export function useCampaignAttribution(id: string | null, model: AttributionModel = 'last') {
  const scope = useAttributionScope();
  return useQuery<CampaignAttribution>({
    queryKey: [...marketingKeys.campaignAttribution(id ?? 'none'), model, ...scope],
    queryFn: () => apiClients.campaigns.get<CampaignAttribution>(`/campaigns/${id}/attribution/summary?model=${model}`),
    enabled: Boolean(id),
  });
}

export function useCampaignExpense(id:string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (entry:CampaignExpense | { reverse:string; reason:string }) =>
      apiClients.campaigns.post<{id:string;repeated:boolean}>(`/campaigns/${encodeURIComponent(id)}/expenses`, entry),
    onSuccess: () => qc.invalidateQueries({queryKey:marketingKeys.attribution}),
  });
}

export function useRecordAttribution() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<
    unknown,
    Error,
    { campaignId: string; dealId: string; amount: number; contactId?: string; currency?: string }
  >({
    mutationFn: ({ campaignId, ...body }) => apiClients.campaigns.post(`/campaigns/${campaignId}/attribution`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: marketingKeys.attribution });
      notify.success(tr('Deal credited to the campaign'));
    },
    onError: (err) => notify.error(tr('Could not credit the deal'), explain(err)),
  });
}
