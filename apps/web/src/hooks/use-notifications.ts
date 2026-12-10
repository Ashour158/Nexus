import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import { apiClients } from '@/lib/api-client';
import type { ListState } from '@/lib/use-bff';

export interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  actionUrl?: string | null;
  isRead: boolean;
  createdAt: string;
}

interface PaginatedNotifications {
  data: NotificationItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export const notificationKeys = {
  all: ['notifications'] as const,
  list: () => [...notificationKeys.all, 'list'] as const,
  unread: () => [...notificationKeys.all, 'unread'] as const,
};

export function useNotifications(limit = 5) {
  return useQuery<PaginatedNotifications>({
    queryKey: [...notificationKeys.list(), limit],
    queryFn: () =>
      apiClients.notification.get<PaginatedNotifications>('/notifications', {
        params: { page: 1, limit },
      }),
    staleTime: 15_000,
  });
}

/**
 * The list state the notifications screen renders, using the same vocabulary as
 * useBffList: loading, ready, empty, forbidden, error.
 *
 * The screen used to read `data?.data ?? []`, so a dead notification service, a
 * 403 and a genuinely quiet inbox all rendered the same bell and "No
 * notifications yet". They are three different facts and this reports which one.
 */
export function useNotificationsList(limit = 50) {
  const query = useNotifications(limit);
  const status = (query.error as AxiosError | null)?.response?.status;
  const rows = query.data?.data ?? [];

  let state: ListState;
  let message = '';
  if (query.isLoading) {
    state = 'loading';
  } else if (query.isError) {
    if (status === 401 || status === 403) {
      state = 'forbidden';
      message = 'You do not have permission to see notifications.';
    } else {
      state = 'error';
      message = 'Couldn\'t reach the notification service.';
    }
  } else {
    state = rows.length === 0 ? 'empty' : 'ready';
  }

  return { state, message, rows, refetch: query.refetch, isFetching: query.isFetching };
}

export function useUnreadNotificationsCount() {
  return useQuery<{ count: number }>({
    queryKey: notificationKeys.unread(),
    queryFn: () => apiClients.notification.get<{ count: number }>('/notifications/unread-count'),
    staleTime: 15_000,
  });
}

export function useMarkNotificationRead() {
  const qc = useQueryClient();
  return useMutation<{ id: string; isRead: boolean }, Error, string>({
    mutationFn: (id) => apiClients.notification.patch<{ id: string; isRead: boolean }>(`/notifications/${id}/read`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: notificationKeys.all });
    },
  });
}

export function useMarkAllNotificationsRead() {
  const qc = useQueryClient();
  return useMutation<{ count: number }, Error, void>({
    mutationFn: () => apiClients.notification.post<{ count: number }>('/notifications/read-all'),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: notificationKeys.all });
    },
  });
}
