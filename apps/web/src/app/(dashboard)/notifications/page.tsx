'use client';

import { useState } from 'react';
import { Bell, Check, CheckCheck, ExternalLink, Lock, RefreshCw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import {
  useNotificationsList,
  useMarkNotificationRead,
  useMarkAllNotificationsRead,
  type NotificationItem,
} from '@/hooks/use-notifications';
import { NotificationAction, NotificationDetail } from '@/components/notifications/notification-action';
import { cn } from '@/lib/cn';
import { formatDate } from '@/lib/format';

/** The message a refused or failed write should show, from the axios error. */
function writeFailureMessage(error: unknown): string {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (status === 401 || status === 403) return 'You do not have permission to change notifications.';
  const detail = (error as { response?: { data?: { error?: { message?: string } | string } } } | null)?.response
    ?.data?.error;
  if (typeof detail === 'string') return detail;
  if (detail && typeof detail === 'object' && detail.message) return detail.message;
  return 'That did not save. Try again.';
}

export default function NotificationsPage() {
  const [detail, setDetail] = useState<NotificationItem | null>(null);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [writeError, setWriteError] = useState<string | null>(null);
  const limit = 50;

  const { state, message, rows, callbacks, refetch, isFetching } = useNotificationsList(limit);
  const markRead = useMarkNotificationRead();
  const markAllRead = useMarkAllNotificationsRead();

  const notifications = rows;
  const filtered = filter === 'unread' ? notifications.filter((n) => !n.isRead) : notifications;
  const unreadCount = notifications.filter((n) => !n.isRead).length;

  // A write the server refused must say so: before this, "Mark all read" did
  // nothing visible on a 403 and the badge simply stayed put.
  const markAll = () => {
    setWriteError(null);
    markAllRead.mutate(undefined, {
      onError: (error) => setWriteError(writeFailureMessage(error)),
    });
  };
  const markOne = (id: string) => {
    setWriteError(null);
    markRead.mutate(id, {
      onError: (error) => setWriteError(writeFailureMessage(error)),
    });
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Bell className="h-6 w-6 text-primary" />
          <h1 className="text-2xl font-semibold text-on-surface">Notifications</h1>
          {unreadCount > 0 && (
            <span className="rounded-full bg-primary px-2.5 py-0.5 text-xs font-medium text-white">
              {unreadCount}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => refetch()}
            disabled={isFetching}
            className="rounded-lg border border-outline-variant p-2 text-on-surface-variant transition hover:bg-surface-container-low"
            title="Refresh"
          >
            <RefreshCw className={cn('h-4 w-4', isFetching && 'animate-spin')} />
          </button>
          {unreadCount > 0 && (
            <button
              onClick={markAll}
              disabled={markAllRead.isPending}
              className="flex items-center gap-1.5 rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm font-medium text-on-surface transition hover:bg-surface-container-low"
            >
              <CheckCheck className="h-4 w-4" />
              Mark all read
            </button>
          )}
        </div>
      </div>

      {callbacks && callbacks.items.length > 0 && <section aria-label="Callback alerts" className="mb-5 rounded-lg border border-outline-variant p-4">
        <h2 className="font-semibold">Callback alerts · Past 7 days</h2>
        <p className="text-sm text-on-surface-variant">Open tasks only. Alert delivery does not confirm a call.</p>
        <ul className="my-2 divide-y divide-outline-variant">
          {callbacks.items.map(item => <li key={item.id} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
            <span>{item.title} · {new Date(item.dueAt).toLocaleString()}</span>
            <span className={item.status === 'missed' ? 'font-semibold text-error' : ''}>
              {item.status === 'missed' ? 'Alert missed' : item.status === 'pending' ? 'Awaiting delivery'
                : 'Alert sent ' + new Date(item.sentAt!).toLocaleTimeString()}
            </span>
          </li>)}
        </ul>
        {callbacks.more && <p className="text-sm">Showing 20 alerts with unsent alerts first.</p>}
        <Link href="/tasks" className="text-primary underline">Review follow-up tasks</Link>
      </section>}

      {writeError ? (
        <div role="alert" className="mb-4 rounded-lg border border-error/30 bg-error/5 p-3 text-sm text-error">
          {writeError}
        </div>
      ) : null}

      <div className="mb-4 flex gap-2 border-b border-outline-variant">
        {(['all', 'unread'] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setFilter(tab)}
            className={cn(
              'px-4 py-2 text-sm font-medium capitalize transition',
              filter === tab
                ? 'border-b-2 border-primary text-primary'
                : 'text-on-surface-variant hover:text-on-surface'
            )}
          >
            {tab}
          </button>
        ))}
      </div>

      {state === 'loading' ? (
        <div className="flex h-48 items-center justify-center text-on-surface-variant">Loading…</div>
      ) : state === 'forbidden' ? (
        <div className="flex h-48 flex-col items-center justify-center gap-2 text-on-surface-variant">
          <Lock className="h-10 w-10 opacity-40" />
          <p className="font-medium text-on-surface">You don&apos;t have permission to see notifications</p>
          <p className="text-sm">Ask an administrator if your role should include them.</p>
        </div>
      ) : state === 'error' ? (
        <div className="flex h-48 flex-col items-center justify-center gap-2 text-on-surface-variant">
          <TriangleAlert className="h-10 w-10 opacity-40" />
          <p className="font-medium text-on-surface-variant">{message}</p>
          <p className="text-sm">This is not the same as having no notifications.</p>
          <button
            onClick={() => void refetch()}
            className="mt-2 rounded-lg border border-outline-variant px-3 py-1.5 text-sm font-medium text-on-surface transition hover:bg-surface-container-low"
          >
            Try again
          </button>
        </div>
      ) : state === 'empty' || filtered.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center gap-2 text-on-surface-variant">
          <Bell className="h-10 w-10 opacity-40" />
          <p>{filter === 'unread' ? 'No unread notifications' : 'No notifications yet'}</p>
        </div>
      ) : (
        <ul className="divide-y divide-outline-variant rounded-xl border border-outline-variant bg-surface">
          {filtered.map((n) => (
            <NotificationRow
              key={n.id}
              notification={n}
              onDetail={setDetail}
              onMarkRead={() => markOne(n.id)}
            />
          ))}
        </ul>
      )}
      <NotificationDetail item={detail} close={() => setDetail(null)} />
    </div>
  );
}

function NotificationRow({
  notification: n,
  onDetail,
  onMarkRead,
}: {
  notification: NotificationItem;
  onDetail: (item: NotificationItem) => void;
  onMarkRead: () => void;
}) {
  return (
    <li className={cn('flex items-start transition hover:bg-surface-container-low', !n.isRead && 'bg-primary-container/40')}>
      <NotificationAction item={n} onRead={onMarkRead} onDetail={onDetail} className="flex min-w-0 flex-1 items-start gap-3 p-4 text-start focus-visible:ring-2">
      {!n.isRead && (
        <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />
      )}
      {n.isRead && <span className="mt-1.5 h-2 w-2 shrink-0" />}
      <div className="min-w-0 flex-1">
        <p className={cn('text-sm', n.isRead ? 'text-on-surface' : 'font-medium text-on-surface')}>
          {n.title}
        </p>
        <p className="mt-0.5 line-clamp-2 text-sm text-on-surface-variant">{n.body}</p>
        <p className="mt-1 text-xs text-on-surface-variant">{formatDate(n.createdAt)}</p>
      </div>
        {n.actionUrl && <ExternalLink aria-hidden className="h-4 w-4" />}
      </NotificationAction>
      <div className="flex shrink-0 items-center gap-1 p-3">
        {!n.isRead && (
          <button
            onClick={onMarkRead}
            className="rounded p-1 text-on-surface-variant transition hover:text-success"
            title="Mark as read"
          >
            <Check className="h-4 w-4" />
          </button>
        )}
      </div>
    </li>
  );
}
