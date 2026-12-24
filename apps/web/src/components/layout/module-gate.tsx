'use client';

import type { ReactNode } from 'react';
import { moduleAccess } from '@/config/navigation-visibility';
import { useAuthStore } from '@/stores/auth.store';
import { PermissionDenied } from '@/components/ui/permission-denied';

/** Use the same permissions as navigation before mounting any module queries. */
export function ModuleGate({ path, children }: { path: string; children: ReactNode }) {
  const allowed = useAuthStore(s => moduleAccess(s.roles, s.isAdmin(), s.hasPermission)(path));
  return allowed ? <>{children}</> : <PermissionDenied />;
}
