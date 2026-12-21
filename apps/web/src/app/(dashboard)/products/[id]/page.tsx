'use client';

import { useParams } from 'next/navigation';
import { useProduct } from '@/hooks/use-products';
import { TableSkeleton } from '@/components/ui/skeleton';
import { useAuthStore } from '@/stores/auth.store';
import { ProductEditor } from '../product-editor';

export default function ProductDetailPage() {
  const id = useParams<{ id: string }>().id;
  const canRead = useAuthStore(s => s.hasPermission('products:read'));
  const query = useProduct(canRead ? id : '');
  if (!canRead) return <p role="alert" className="p-6">You do not have permission to view products.</p>;
  if (query.isLoading) return <TableSkeleton rows={6} cols={3} />;
  if (!query.data) return <p role="alert" className="p-6">Could not load product. <button type="button" className="underline" onClick={() => void query.refetch()}>Retry</button></p>;
  return <ProductEditor key={id} product={query.data} />;
}
