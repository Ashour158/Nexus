import { useAuthStore } from '@/stores/auth.store';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaginatedResult } from '@nexus/shared-types';
import { apiClients } from '@/lib/api-client';

/**
 * User reference-data hook for owner/assignee selectors. Targets the auth
 * service (Section 34.1 `GET /users`) — hence the use of `apiClients.auth`
 * rather than the default CRM client.
 */

export interface UserRef {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  directoryLabel?: string;
  isActive: boolean;
  identitySyncPending?: boolean;
  /**
   * Flattened role list for UI gating/display. The auth service returns roles
   * as `userRoles: [{ role: { id, name } }]`; `useUsers` normalizes that into
   * this flat `roles` array so consumers (users table role column, account
   * page) can read `user.roles[].id`/`.name` directly.
   */
  roles?: Array<{ id: string; name: string }>;
  /** Raw relation as returned by the API, before normalization. */
  userRoles?: Array<{ role: { id: string; name: string } }>;
  phone?: string | null;
  timezone?: string | null;
  language?: string | null;
  lastLoginAt?: string | null;
}

/** Normalize the API's `userRoles` relation into a flat `roles` array. */
function normalizeUserRoles(user: UserRef): UserRef {
  if (user.roles && user.roles.length > 0) return user;
  const flat = (user.userRoles ?? [])
    .map((ur) => ur?.role)
    .filter((r): r is { id: string; name: string } => Boolean(r && r.id));
  return { ...user, email: user.email ?? '', roles: flat };
}

export interface RoleRef {
  id: string;
  name: string;
  isSystem?: boolean;
}

export const userKeys = {
  all: ['users'] as const,
  lists: () => [...userKeys.all, 'list'] as const,
  list: (filters: Record<string, unknown>) =>
    [...userKeys.lists(), filters] as const,
};

export interface UserListFilters {
  forMeeting?: boolean;
  forApproval?: boolean;
  forContact?: boolean;
  forDeal?: boolean;
  forTask?: boolean;
  forLead?: boolean;
  forTicket?: boolean;
  search?: string;
  limit?: number;
  page?: number;
  isActive?: boolean;
  roleId?: string;
}

// A caller that sets page owns its pagination. Unpaged selectors need all
// matches, but only in bounded, abortable requests. Small count probes (e.g.
// onboarding) must not turn into a directory sweep.
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export function useUsers(filters: UserListFilters = {}) {
  const tenant = useAuthStore(s => s.tenantId);
  const viewer = useAuthStore(s => s.userId);
  const restricted = useAuthStore(s => Boolean(s.userId) && !s.hasPermission('users:read'));
  const mayAssignContact = useAuthStore(s => s.hasPermission('contacts:create') || s.hasPermission('contacts:update'));
  const mayAssignDeal = useAuthStore(s => s.hasPermission('deals:create') || s.hasPermission('deals:update'));
  const mayAssignTask = useAuthStore(s => s.hasPermission('activities:create') || s.hasPermission('activities:update'));
  const mayAssignLead = useAuthStore(s => s.hasPermission('leads:create') || s.hasPermission('leads:update'));
  const directory = restricted || Boolean(filters.forMeeting || filters.forContact || filters.forApproval || filters.forTicket || filters.forTask || filters.forDeal || filters.forLead);
  const aggregate = filters.page === undefined && (filters.limit ?? PAGE_SIZE) >= PAGE_SIZE;
  const normalized = {
    ...(filters.forMeeting && { forMeeting: 'true' }),
    ...(filters.forContact && mayAssignContact && { forContact: 'true' }),
    ...(filters.forDeal && mayAssignDeal && { forDeal: 'true' }),
    ...(filters.forTask && mayAssignTask && { forTask: 'true' }),
    ...(filters.forLead && mayAssignLead && { forLead: 'true' }),
    ...(filters.forApproval && { forApproval: 'true' }),
    ...(filters.forTicket && { forTicket: 'true' }),
    search: filters.search?.trim() || undefined,
    page: filters.page ?? 1,
    limit: Math.min(filters.limit ?? PAGE_SIZE, PAGE_SIZE),
    isActive: filters.isActive,
    roleId: filters.roleId,
  };
  return useQuery<PaginatedResult<UserRef>>({
    queryKey: userKeys.list({ ...normalized, tenant, viewer, directory, aggregate }),
    queryFn: async ({ signal }) => {
      const load = (page: number) =>
        apiClients.auth.get<PaginatedResult<UserRef>>(directory ? '/me/directory' : '/users', {
          params: { ...normalized, page }, signal,
        });
      const first = await load(normalized.page);
      if (!aggregate) return first;

      const pages = first.totalPages ?? Math.ceil(first.total / normalized.limit);
      if (pages > MAX_PAGES) throw new Error('Too many team members. Narrow your search.');
      const unique = new Map(first.data.map(user => [user.id, user]));
      for (let page = 2; page <= pages; page++) {
        const next = await load(page);
        if (next.page !== page) throw new Error('Directory page changed. Please refresh.');
        for (const user of next.data) unique.set(user.id, user);
      }
      const data = Array.from(unique.values());
      return { ...first, data, total: data.length, totalPages: data.length ? 1 : 0,
        page: 1, limit: Math.max(data.length, first.limit), hasNextPage: false, hasPrevPage: false };
    },
    staleTime: 60_000,
    select: (result) => ({
      ...result,
      data: (result.data ?? []).map(normalizeUserRoles),
    }),
  });
}

export function useRoles() {
  return useQuery<PaginatedResult<RoleRef>>({
    queryKey: [...userKeys.all, 'roles'],
    queryFn: () => apiClients.auth.get<PaginatedResult<RoleRef>>('/roles', { params: { limit: 100 } }),
    staleTime: 5 * 60_000,
  });
}

export function useInviteUser() {
  const qc = useQueryClient();
  return useMutation<
    UserRef,
    Error,
    { email: string; firstName: string; lastName: string; roleIds: string[]; sendEmail?: boolean }
  >({
    mutationFn: (data) => apiClients.auth.post<UserRef>('/users/invite', data),
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}

export interface SendInvitationInput {
  departmentId?: string;
  levelId?: string;
  managerId?: string;
  jobTitle?: string;
  email: string;
  firstName?: string;
  lastName?: string;
  roleIds?: string[];
  expiresInDays?: number;
}

/**
 * Sends an organisation invitation (POST /invitations), the canonical invite
 * path in auth-service: the invitee receives a token link and becomes a user
 * when they accept it. `useInviteUser` above still creates a user with a
 * temporary password and is kept for the onboarding flow that expects one.
 */
export function useSendInvitation() {
  const qc = useQueryClient();
  return useMutation<
    { id: string; email: string; expiresAt?: string; resent?: boolean },
    Error,
    SendInvitationInput
  >({
    mutationFn: (data) => apiClients.auth.post('/invitations', data),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: userKeys.all });
      void qc.invalidateQueries({ queryKey: ['invitations'] });
    },
  });
}

export function useUpdateUser() {
  const qc = useQueryClient();
  return useMutation<
    UserRef,
    Error,
    { id: string; data: Partial<{ firstName: string; lastName: string; phone: string; timezone: string; language: string; isActive: boolean }> }
  >({
    mutationFn: ({ id, data }) => apiClients.auth.patch<UserRef>(`/users/${id}`, data),
    onSuccess: (_u, { id }) => {
      qc.invalidateQueries({ queryKey: userKeys.all });
      qc.invalidateQueries({ queryKey: [...userKeys.all, 'detail', id] });
    },
  });
}

export function useAssignUserRoles() {
  const qc = useQueryClient();
  return useMutation<UserRef, Error, { id: string; roleIds: string[] }>({
    mutationFn: ({ id, roleIds }) =>
      apiClients.auth.patch<UserRef>(`/users/${id}/roles`, { roleIds }),
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}

export function useDeactivateUser() {
  const qc = useQueryClient();
  return useMutation<{ id: string; deactivated: boolean }, Error, string>({
    mutationFn: (id) => apiClients.auth.delete<{ id: string; deactivated: boolean }>(`/users/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}

/**
 * Admin-triggered password reset. Returns a one-time temporary password for the
 * admin to convey to the user (they must change it on next login).
 */
export function useResetUserPassword() {
  const qc = useQueryClient();
  return useMutation<{ id: string; temporaryPassword: string }, Error, string>({
    mutationFn: (id) =>
      apiClients.auth.post<{ id: string; temporaryPassword: string }>(`/users/${id}/reset-password`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}
