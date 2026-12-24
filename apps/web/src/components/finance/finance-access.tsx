'use client';

import type { ReactNode } from 'react';
import { useAuthStore } from '@/stores/auth.store';

export function FinanceDenied({ action }: { action: string }) {
  return (
    <div className="p-6">
      <p role="alert" className="rounded-lg bg-warning-container p-4 text-sm text-on-warning-container">
        You do not have permission to {action}. Ask your workspace administrator for access.
      </p>
    </div>
  );
}

// Keep restricted screens unmounted so they never fetch protected rows or
// render create, filter, export or retry controls a user cannot use.
export function FinanceAccess({ permission, action, children }: {
  permission: string; action: string; children: ReactNode;
}) {
  const allowed = useAuthStore(state => state.hasPermission(permission));
  return allowed ? <>{children}</> : <FinanceDenied action={action} />;
}
