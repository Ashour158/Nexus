import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';
import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';

/**
 * React Query hooks for the Marketing Campaigns domain.
 *
 * Backend: campaign-service (`apiClients.campaigns`, base → `/api/v1`).
 * Every endpoint returns the standard `{ success, data }` envelope which the
 * typed client already unwraps, so query functions receive the inner `data`.
 * NOTE: list/members endpoints also return a top-level `pagination` object, but
 * `unwrap()` only surfaces `data` (the items array) — pagination is driven
 * client-side via a page-length heuristic.
 */

// ─── Types ────────────────────────────────────────────────────────────────

export type CampaignType = 'EMAIL' | 'SOCIAL' | 'EVENT' | 'WEBINAR' | 'PAID' | 'OTHER';
export type CampaignStatus =
  | 'DRAFT'
  | 'SCHEDULED'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'ARCHIVED';
export type MemberEntity = 'LEAD' | 'CONTACT';
export type MemberStatus =
  | 'PENDING'
  | 'SENT'
  | 'OPENED'
  | 'CLICKED'
  | 'BOUNCED'
  | 'UNSUBSCRIBED'
  | 'CONVERTED';

export interface Campaign {
  id: string;
  tenantId: string;
  name: string;
  type: CampaignType;
  status: CampaignStatus;
  subject?: string | null;
  fromName?: string | null;
  fromEmail?: string | null;
  contentHtml?: string | null;
  templateId?: string | null;
  scheduledAt?: string | null;
  budget?: number | null;
  ownerId: string;
  tags?: string[];
  customFields?: Record<string, unknown>;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  memberCount?: number;
}

export interface CampaignMember {
  id: string;
  tenantId: string;
  campaignId: string;
  entityType: MemberEntity;
  entityId: string;
  email: string;
  status: MemberStatus;
  createdAt: string;
  sentAt?: string | null;
  openedAt?: string | null;
  clickedAt?: string | null;
}

export interface CampaignMetrics {
  attribution?: { sourced: number; influenced: number; unpriced: number; revenue: Record<string, string> };
  audience?: { added: number; removed: number; frozen: boolean; excluded: number };
  delivery?: { requested: number; accepted: number; failed: number; suppressed: number; bounced: number };
  campaignId: string;
  status: CampaignStatus;
  total: number;
  counts: Record<MemberStatus, number>;
  rates: {
    openRate: number;
    clickRate: number;
    bounceRate: number;
    unsubscribeRate: number;
    conversionRate: number;
    deliveryRate: number;
  };
}

export interface CampaignListFilters {
  type?: CampaignType;
  status?: CampaignStatus;
  ownerId?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface CreateCampaignInput {
  name: string;
  type?: CampaignType;
  subject?: string;
  fromName?: string;
  fromEmail?: string;
  contentHtml?: string;
  templateId?: string;
  scheduledAt?: string;
  budget?: number;
  ownerId: string;
  tags?: string[];
}

export type UpdateCampaignInput = Partial<CreateCampaignInput>;

export interface MemberInput {
  entityType: MemberEntity;
  entityId: string;
  email: string;
}

// ─── Query-key factory ──────────────────────────────────────────────────────

export const campaignKeys = {
  all: ['campaigns'] as const,
  lists: () => [...campaignKeys.all, 'list'] as const,
  list: (f: CampaignListFilters) => [...campaignKeys.lists(), f] as const,
  details: () => [...campaignKeys.all, 'detail'] as const,
  detail: (id: string) => [...campaignKeys.details(), id] as const,
  membersList: (id: string) => [...campaignKeys.detail(id), 'members'] as const,
  members: (id: string, status?: string) =>
    [...campaignKeys.membersList(id), status ?? 'all'] as const,
  metrics: (id: string) => [...campaignKeys.detail(id), 'metrics'] as const,
};

// ─── Queries ────────────────────────────────────────────────────────────────

export function useCampaigns(filters: CampaignListFilters = {}) {
  const params: Record<string, unknown> = {};
  if (filters.type) params.type = filters.type;
  if (filters.status) params.status = filters.status;
  if (filters.ownerId) params.ownerId = filters.ownerId;
  if (filters.search) params.search = filters.search;
  params.page = filters.page ?? 1;
  params.limit = filters.limit ?? 20;

  return useQuery<Campaign[]>({
    queryKey: campaignKeys.list(filters),
    queryFn: () => apiClients.campaigns.get<Campaign[]>('/campaigns', { params }),
    staleTime: 30_000,
    retry: false,
  });
}

export function useCampaign(id: string) {
  return useQuery<Campaign>({
    queryKey: campaignKeys.detail(id),
    queryFn: () => apiClients.campaigns.get<Campaign>(`/campaigns/${id}`),
    enabled: Boolean(id),
  });
}

export function useCampaignMembers(id: string, status?: MemberStatus) {
  return useQuery<CampaignMember[]>({
    queryKey: campaignKeys.members(id, status),
    queryFn: () => {
      const load = async () => {
        const all: CampaignMember[] = [];
        for (let page = 1; ; page++) {
          const batch = await apiClients.campaigns.get<CampaignMember[]>(`/campaigns/${id}/members`,
            { params: { page, limit: 200, status } });
          all.push(...batch);
          if (batch.length < 200) return all;
        }
      };
      return load();
    },
    enabled: Boolean(id),
  });
}

export function useCampaignMetrics(id: string) {
  return useQuery<CampaignMetrics>({
    queryKey: campaignKeys.metrics(id),
    queryFn: () => apiClients.campaigns.get<CampaignMetrics>(`/campaigns/${id}/metrics`),
    enabled: Boolean(id),
  });
}

// ─── Mutations ──────────────────────────────────────────────────────────────

export function useCreateCampaign() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<Campaign, Error, CreateCampaignInput>({
    mutationFn: (data) => apiClients.campaigns.post<Campaign>('/campaigns', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: campaignKeys.lists() });
      notify.success(tr('Campaign created'));
    },
    onError: (err) => notify.error(tr('Failed to create campaign'), explain(err)),
  });
}

export function useUpdateCampaign() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<Campaign, Error, { id: string; data: UpdateCampaignInput }>({
    mutationFn: ({ id, data }) =>
      apiClients.campaigns.patch<Campaign>(`/campaigns/${id}`, data),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: campaignKeys.detail(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.lists() });
      notify.success(tr('Campaign updated'));
    },
    onError: (err) => notify.error(tr('Failed to update campaign'), explain(err)),
  });
}

export function useDeleteCampaign() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) => apiClients.campaigns.delete<void>(`/campaigns/${id}`),
    onSuccess: (_d, id) => {
      qc.removeQueries({ queryKey: campaignKeys.detail(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.lists() });
      notify.success(tr('Campaign deleted'));
    },
    onError: (err) => notify.error(tr('Failed to delete campaign'), explain(err)),
  });
}

export function useChangeCampaignStatus() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<Campaign, Error, { id: string; status: CampaignStatus }>({
    mutationFn: ({ id, status }) =>
      apiClients.campaigns.post<Campaign>(`/campaigns/${id}/status`, { status }),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: campaignKeys.detail(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.metrics(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.lists() });
      notify.success(tr('Campaign status updated'));
    },
    onError: (err) => notify.error(tr('Status change failed'), explain(err)),
  });
}

export function useSendCampaign() {
  const { tr, explain, locale } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<
    { campaign: Campaign; requested: number },
    Error,
    string
  >({
    mutationFn: (id) =>
      apiClients.campaigns.post<{ campaign: Campaign; requested: number }>(
        `/campaigns/${id}/send`
      ),
    onSuccess: (res, id) => {
      qc.invalidateQueries({ queryKey: campaignKeys.detail(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.metrics(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.lists() });
      notify.success(locale === 'ar' ? `${res.requested} طلب إرسال جديد في الانتظار. التسليم قيد التنفيذ.` : `${res.requested} new send request(s) queued. Delivery is pending.`);
    },
    onError: (err) => notify.error(tr('Send failed'), explain(err)),
  });
}

export function useAddCampaignMembers() {
  const { tr, explain, locale } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<
    { added: number; requested: number },
    Error,
    { id: string; members: MemberInput[]; bulk?: boolean }
  >({
    mutationFn: ({ id, members, bulk }) =>
      apiClients.campaigns.post<{ added: number; requested: number }>(
        `/campaigns/${id}/members${bulk ? '/import' : ''}`,
        { members }
      ),
    onSuccess: (res, { id }) => {
      qc.invalidateQueries({ queryKey: campaignKeys.membersList(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.metrics(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.detail(id) });
      notify.success(locale === 'ar' ? `${res.added} أضيفوا · ${res.requested - res.added} دون تغيير` : `${res.added} added · ${res.requested - res.added} unchanged`);
    },
    onError: (err) => notify.error(tr('Failed to add members'), explain(err)),
  });
}

export function useRemoveCampaignMember() {
  const { tr, explain } = useMarketingCopy();
  const qc = useQueryClient();
  return useMutation<
    { deleted: boolean },
    Error,
    { id: string; memberId: string }
  >({
    mutationFn: ({ id, memberId }) =>
      apiClients.campaigns.delete<{ deleted: boolean }>(
        `/campaigns/${id}/members/${memberId}`
      ),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: campaignKeys.membersList(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.metrics(id) });
      qc.invalidateQueries({ queryKey: campaignKeys.detail(id) });
      notify.success(tr('Member removed'));
    },
    onError: (err) => notify.error(tr('Failed to remove member'), explain(err)),
  });
}
