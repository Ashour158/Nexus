'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';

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
  id: string;
  entityId: string;
  enrollmentId?: string | null;
  status: string;
  error?: string | null;
  enrolledAt: string;
}

export interface AttributionSummaryRow {
  campaignId: string;
  campaignName: string;
  status?: string;
  deals: number;
  revenue: number;
  currency: string;
}

export interface CampaignAttribution {
  campaignId: string;
  campaignName: string;
  deals: number;
  revenue: number;
  currency: string;
  averageDeal: number;
  members: number;
  convertedMembers: number;
  conversionRate: number;
  attributedDeals: Array<{ dealId: string; amount: number; currency: string; contactId?: string | null; at: string }>;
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
  const qc = useQueryClient();
  return useMutation<Segment, Error, { name: string; description?: string; definition: SegmentDefinition }>({
    mutationFn: (data) => apiClients.campaigns.post<Segment>('/segments', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: marketingKeys.segments });
      notify.success('Segment saved');
    },
    onError: (err) => notify.error('Could not save the segment', err.message),
  });
}

export function usePreviewSegment() {
  return useMutation<SegmentPreview, Error, SegmentDefinition>({
    mutationFn: (definition) => apiClients.campaigns.post<SegmentPreview>('/segments/preview', definition),
    onError: (err) => notify.error('Could not preview the segment', err.message),
  });
}

export function useEvaluateSegment() {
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
      notify.success(`Segment evaluated: ${result.matched} of ${result.candidates} records matched`);
    },
    onError: (err) => notify.error('Could not evaluate the segment', err.message),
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
  const qc = useQueryClient();
  return useMutation<
    MarketingJourney,
    Error,
    { name: string; campaignId: string; workflowJourneyId: string; segmentId?: string; description?: string }
  >({
    mutationFn: (data) => apiClients.campaigns.post<MarketingJourney>('/marketing/journeys', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: marketingKeys.journeys });
      notify.success('Journey created');
    },
    onError: (err) => notify.error('Could not create the journey', err.message),
  });
}

export function useLaunchJourney() {
  const qc = useQueryClient();
  return useMutation<{ enrolled: number; failed: number; audience: number }, Error, string>({
    mutationFn: (id) => apiClients.campaigns.post(`/marketing/journeys/${id}/launch`, {}),
    onSuccess: (result, id) => {
      qc.invalidateQueries({ queryKey: marketingKeys.journeys });
      qc.invalidateQueries({ queryKey: marketingKeys.enrollments(id) });
      notify.success(`Enrolled ${result.enrolled} of ${result.audience} people`);
    },
    onError: (err) => notify.error('Could not launch the journey', err.message),
  });
}

export function useRefreshJourney() {
  const qc = useQueryClient();
  return useMutation<{ updated: number; total: number; engineTotal?: number }, Error, string>({
    mutationFn: (id) => apiClients.campaigns.post(`/marketing/journeys/${id}/refresh`, {}),
    onSuccess: (result, id) => {
      qc.invalidateQueries({ queryKey: marketingKeys.enrollments(id) });
      notify.success(`Updated ${result.updated} of ${result.total} enrollments from the engine`);
    },
    onError: (err) => notify.error('Could not refresh from the engine', err.message),
  });
}

// ─── Attribution ──────────────────────────────────────────────────────────

export function useAttributionSummary() {
  return useQuery<AttributionSummaryRow[]>({
    queryKey: marketingKeys.attribution,
    queryFn: () => apiClients.campaigns.get<AttributionSummaryRow[]>('/attribution/summary'),
    staleTime: 15_000,
  });
}

export function useCampaignAttribution(id: string | null) {
  return useQuery<CampaignAttribution>({
    queryKey: id ? marketingKeys.campaignAttribution(id) : ['marketing', 'attribution', 'none'],
    queryFn: () => apiClients.campaigns.get<CampaignAttribution>(`/campaigns/${id}/attribution/summary`),
    enabled: Boolean(id),
  });
}

export function useRecordAttribution() {
  const qc = useQueryClient();
  return useMutation<
    unknown,
    Error,
    { campaignId: string; dealId: string; amount: number; contactId?: string; currency?: string }
  >({
    mutationFn: ({ campaignId, ...body }) => apiClients.campaigns.post(`/campaigns/${campaignId}/attribution`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: marketingKeys.attribution });
      notify.success('Deal credited to the campaign');
    },
    onError: (err) => notify.error('Could not credit the deal', err.message),
  });
}
