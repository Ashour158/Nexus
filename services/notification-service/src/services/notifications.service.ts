import { NotFoundError } from '@nexus/service-utils';
import type { NotificationPrisma } from '../prisma.js';
import type {
  Notification,
  Prisma,
} from '../../../../node_modules/.prisma/notification-client/index.js';

/**
 * Notifications service — reads and mutations for the in-app inbox.
 *
 * Every query is scoped by `tenantId` + `userId` so one tenant's notifications
 * never leak into another's inbox.
 */

export interface NotificationListFilters {
  isRead?: boolean;
  type?: string;
  entityType?: string;
  entityId?: string;
}

export interface NotificationListPagination {
  page: number;
  limit: number;
}

export interface PaginatedNotifications {
  data: Notification[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

// Notification delivery does not carry the viewer's current CRM field policy.
// Old rows can include both a rendered amount and machine-readable metadata.
export function safeNotification(row: Notification): Notification {
  if (row.type === 'deal.won') {
    return {...row, body:'Congratulations! You won this deal. Open it to review the next steps.', metadata:{}};
  }
  if (row.type === 'DEAL_CREATED' || row.type === 'deal.created') {
    return {...row, body:'A new deal was created. Open it to review the details.', metadata:{}};
  }
  return [row.title,row.body].some(value=>value?.includes('"ciphertext"'))
    ? {...row,title:'Follow-up reminder',body:'Open the linked record to review the next step.',metadata:{}}
    : row;
}

export function createNotificationsService(prisma: NotificationPrisma) {
  return {
    async listNotifications(
      tenantId: string,
      userId: string,
      filters: NotificationListFilters,
      pagination: NotificationListPagination
    ): Promise<PaginatedNotifications> {
      const where: Prisma.NotificationWhereInput = {
        tenantId,
        userId,
        ...(filters.isRead !== undefined ? { isRead: filters.isRead } : {}),
        ...(filters.type ? { type: filters.type } : {}),
        ...(filters.entityType ? { entityType: filters.entityType } : {}),
        ...(filters.entityId ? { entityId: filters.entityId } : {}),
      };
      const page = Math.max(1, pagination.page);
      const limit = Math.min(100, Math.max(1, pagination.limit));
      const skip = (page - 1) * limit;
      // Callback form: on the tenant-scoped client an array of delegate calls
      // commits each element before the batch is rejected, so it is not one
      // transaction at all (A10).
      const [total, rows] = await prisma.$transaction(async (tx) => {
        const total = await tx.notification.count({ where });
        const rows = await tx.notification.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ isRead: 'asc' }, { createdAt: 'desc' }],
        });
        return [total, rows] as const;
      });
      const totalPages = Math.max(1, Math.ceil(total / limit));
      return {
        data: rows.map(safeNotification),
        total,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      };
    },

    async getUnreadCount(tenantId: string, userId: string): Promise<number> {
      return prisma.notification.count({
        where: { tenantId, userId, isRead: false },
      });
    },

    async markAsRead(
      tenantId: string,
      userId: string,
      id: string
    ): Promise<Notification> {
      const existing = await prisma.notification.findFirst({
        where: { id, tenantId, userId },
      });
      if (!existing) throw new NotFoundError('Notification', id);
      if (existing.isRead) return safeNotification(existing);
      return safeNotification(await prisma.notification.update({
        where: { id },
        data: { isRead: true, readAt: new Date() },
      }));
    },

    async markAllRead(
      tenantId: string,
      userId: string
    ): Promise<{ count: number }> {
      const res = await prisma.notification.updateMany({
        where: { tenantId, userId, isRead: false },
        data: { isRead: true, readAt: new Date() },
      });
      return { count: res.count };
    },

    async deleteNotification(
      tenantId: string,
      userId: string,
      id: string
    ): Promise<void> {
      const existing = await prisma.notification.findFirst({
        where: { id, tenantId, userId },
      });
      if (!existing) throw new NotFoundError('Notification', id);
      await prisma.notification.delete({ where: { id } });
    },
  };
}

export type NotificationsService = ReturnType<
  typeof createNotificationsService
>;
