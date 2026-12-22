'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import type { NotificationItem } from '@/hooks/use-notifications';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

export function recordPath(value?: string | null, origin?: string) {
  if (!value || !origin || value !== value.trim() || value.includes('\\') || /[\u0000-\u001f]/.test(value)) return null;
  if (!/^\/(?!\/)|^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password || /^\/(?:\/|api(?:\/|$)|bff(?:\/|$)|_next(?:\/|$))/i.test(url.pathname)) return null;
    return url.pathname.replace(/^\/support\/tickets\/(?=[\w-]+$)/, '/tickets/') + url.search + url.hash;
  } catch {
    return null;
  }
}

export function NotificationAction({ item, onRead, onDetail, onFollow, children, className }: {
  item: NotificationItem;
  onRead: () => void;
  onDetail: (item: NotificationItem) => void;
  onFollow?: () => void;
  children: ReactNode;
  className: string;
}) {
  const target = item.actionUrl === '/tickets' && item.entityType?.toLowerCase() === 'ticket' &&
    item.entityId && /^[\w-]+$/.test(item.entityId) ? '/tickets/' + item.entityId : item.actionUrl;
  const href = recordPath(target, typeof window !== 'undefined' ? window.location.origin : undefined);
  const read = () => { if (!item.isRead) onRead(); };
  return href ? (
    <Link href={href} prefetch={false} onClick={() => { read(); onFollow?.(); }} className={className}>{children}</Link>
  ) : (
    <button type="button" aria-haspopup="dialog" onClick={() => { read(); onDetail(item); }} className={className}>{children}</button>
  );
}

export function NotificationDetail({ item, close }: { item: NotificationItem | null; close: () => void }) {
  if (!item) return null;
  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent>
        <DialogTitle>{item.title}</DialogTitle>
        <DialogDescription className="whitespace-pre-wrap break-words">{item.body}</DialogDescription>
        <time className="text-xs text-on-surface-variant" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
      </DialogContent>
    </Dialog>
  );
}
