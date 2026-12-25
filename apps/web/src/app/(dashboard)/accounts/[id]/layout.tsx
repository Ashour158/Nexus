import type { ReactNode } from 'react';
import { RecordBoundary } from '@/components/crm/record-boundary';

export default function Layout({ children }: { children: ReactNode }) {
  return <RecordBoundary collection="accounts">{children}</RecordBoundary>;
}
