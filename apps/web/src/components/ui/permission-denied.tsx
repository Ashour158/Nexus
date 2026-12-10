'use client';

import { ShieldAlert } from 'lucide-react';
import { useT } from '@/i18n/provider';

/**
 * The state a screen shows when the caller is signed in but the permission
 * matrix says no.
 *
 * This is deliberately distinct from the error state: an error means "we could
 * not load this", a permission state means "we loaded nothing on purpose and
 * you need a different role". Mixing the two is how a viewer ends up filing a
 * bug against a screen they were never allowed to see.
 *
 * It never leaks the record: no names, no counts, no ids. The only affordance is
 * the permission it would take, and who to ask.
 */
export interface PermissionDeniedProps {
  /** Permission the screen requires, e.g. `settings:update`. */
  permission?: string;
  /** Override the default copy (already-translated string). */
  title?: string;
  description?: string;
}

export function PermissionDenied({ permission, title, description }: PermissionDeniedProps) {
  const t = useT();
  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-auto flex max-w-lg flex-col items-center justify-center px-6 py-16 text-center"
    >
      <span className="mb-4 inline-flex h-12 w-12 items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant">
        <ShieldAlert className="h-6 w-6" aria-hidden="true" />
      </span>
      <h2 className="text-base font-semibold text-on-surface">
        {title ?? t('states.permissionTitle', undefined, "You don't have access to this page")}
      </h2>
      <p className="mt-2 max-w-sm text-sm text-on-surface-variant">
        {description ??
          t(
            'states.permissionDescription',
            undefined,
            "Your role doesn't include this permission. Ask an administrator if you need it."
          )}
      </p>
      {permission ? (
        <p className="mt-3 rounded-md bg-surface-container-low px-2 py-1 font-mono text-xs text-on-surface-variant">
          {permission}
        </p>
      ) : null}
      <a
        href="mailto:?subject=Access%20request"
        className="mt-4 text-sm font-semibold text-primary underline-offset-4 hover:underline"
      >
        {t('states.requestAccess', undefined, 'Request access')}
      </a>
    </div>
  );
}

/**
 * Inline variant for a control (a button, a section) the viewer may see but not
 * use. Renders nothing when `allowed`, so callers can wrap without branching.
 */
export function RequirePermission({
  allowed,
  children,
  fallback,
}: {
  allowed: boolean;
  children: React.ReactNode;
  fallback?: React.ReactNode;
}) {
  if (allowed) return <>{children}</>;
  return <>{fallback ?? null}</>;
}
