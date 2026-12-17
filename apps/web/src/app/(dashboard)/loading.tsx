import { TableSkeleton } from '@/components/ui/skeleton';

export default function DashboardLoading() {
  return (
    <div role="status" aria-label="Loading workspace" className="space-y-5 motion-safe:animate-pulse">
      <div className="h-7 w-44 rounded bg-surface-container-highest" />
      <div className="flex items-center gap-4 border-y border-outline-variant py-4">
        <div className="h-8 w-60 rounded bg-surface-container" />
        <div className="ms-auto h-8 w-24 rounded bg-primary-container" />
      </div>
      <TableSkeleton rows={7} />
    </div>
  );
}
