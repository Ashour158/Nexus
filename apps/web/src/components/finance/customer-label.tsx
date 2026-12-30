'use client';

import Link from 'next/link';
import type { useCustomerLabels } from '@/hooks/use-customer-labels';

export function CustomerLabel({ labels, id, collection }: {
  labels: ReturnType<typeof useCustomerLabels>;
  id?: string | null;
  collection: 'accounts' | 'contacts';
}) {
  if (!id) return <>—</>;
  if (labels.pending) return <span role="status">Loading…</span>;
  if (labels.failed) {
    return <button type="button" className="text-primary underline" onClick={() => void labels.retry()}>
      Retry {collection === 'accounts' ? 'account' : 'contact'} name
    </button>;
  }
  const name = labels.label(id);
  return name
    ? <Link href={`/${collection}/${id}`} className="font-semibold text-primary hover:underline">{name}</Link>
    : <span className="text-on-surface-variant">Unavailable in your scope</span>;
}
