'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { useBffList } from '@/lib/use-bff';

/**
 * Tells an admin, on the screens they already use, that record sharing is not
 * configured for some modules.
 *
 * WHY THIS EXISTS: an unconfigured module is PRIVATE (see
 * DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED in crm-service/lib/sharing.ts). A new
 * tenant therefore starts with colleagues unable to see each other's records,
 * which is the safe default and looks exactly like a broken product. The answer
 * is to direct administrators to the sharing settings for review.
 *
 * Only rendered for a caller who can read the sharing settings: without
 * `settings:read` the request would 403 and an empty list would read as
 * "nothing configured", which is a claim this component cannot make.
 */

const MODULES = ['account', 'contact', 'deal', 'lead'] as const;
const DISMISS_KEY = 'nexus-sharing-notice-dismissed';

interface OrgDefault {
  id: string;
  module: string;
  accessLevel: string;
}

export function UnconfiguredSharingBanner(): JSX.Element | null {
  const permissions = useAuthStore((s) => s.permissions);
  const canReadSettings = permissions.some(p => ['*', 'settings:*', 'settings:read', 'settings:read:all'].includes(p));
  const owd = useBffList<OrgDefault>(canReadSettings ? '/bff/crm/sharing/org-defaults' : null);
  const key = useAuthStore(s => [DISMISS_KEY,s.tenantId,s.userId].join('/'));
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    try {
      setDismissed(sessionStorage.getItem(key) === '1');
    } catch {
      /* sessionStorage unavailable — show it */
    }
  }, [key]);

  if (!canReadSettings || dismissed || (owd.state !== 'ready' && owd.state !== 'empty')) return null;

  const unconfigured = MODULES.filter((m) => !owd.rows.some((row) => row.module === m));
  if (unconfigured.length === 0) return null;

  const dismiss = () => {
    try {
      sessionStorage.setItem(key, '1');
    } catch {
      /* ignore persistence failure */
    }
    setDismissed(true);
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-warning/40 bg-warning-container px-4 py-2 text-sm text-on-warning-container"
    >
      <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="flex-1">
        Sharing is not configured for {unconfigured.join(', ')}. Only owners, admins and people a record has
        been shared with can see those records. Review the defaults before broadening access.
      </p>
      <Link
        href="/settings/data-sharing"
        className="text-xs font-medium underline underline-offset-2 hover:no-underline"
      >
        Review sharing settings
      </Link>
      <button
        onClick={dismiss}
        className="rounded p-1 hover:bg-warning/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        aria-label="Dismiss sharing notice"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
