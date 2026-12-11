'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { useBff, useBffList } from '@/lib/use-bff';

/**
 * Tells an admin, on the screens they already use, that record sharing is not
 * configured for some modules.
 *
 * WHY THIS EXISTS: an unconfigured module is PRIVATE (see
 * DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED in crm-service/lib/sharing.ts). A new
 * tenant therefore starts with colleagues unable to see each other's records,
 * which is the safe default and looks exactly like a broken product. The answer
 * is to say so where it is noticed, with the one click that changes it, rather
 * than to loosen the default.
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
  const canReadSettings = permissions.includes('settings:read');
  const owd = useBffList<OrgDefault>(canReadSettings ? '/bff/crm/sharing/org-defaults' : null);
  const { post } = useBff();
  const [dismissed, setDismissed] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);

  useEffect(() => {
    try {
      if (sessionStorage.getItem(DISMISS_KEY) === '1') setDismissed(true);
    } catch {
      /* sessionStorage unavailable — show it */
    }
  }, []);

  if (!canReadSettings || dismissed || owd.state !== 'ready') return null;

  const unconfigured = MODULES.filter((m) => !owd.rows.some((row) => row.module === m));
  if (unconfigured.length === 0) return null;

  const dismiss = () => {
    try {
      sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* ignore persistence failure */
    }
    setDismissed(true);
  };

  const openToEveryone = async (module: string) => {
    setOpening(module);
    const res = await post('/bff/crm/sharing/org-defaults', {
      module,
      accessLevel: 'PUBLIC_READ_WRITE',
      grantHierarchyAccess: true,
    });
    setOpening(null);
    if (res.ok) void owd.reload();
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-warning/40 bg-warning-container px-4 py-2 text-sm text-on-warning-container"
    >
      <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="flex-1">
        Sharing is not configured for {unconfigured.join(', ')}. Only owners, admins and people a record has
        been shared with can see those records. This is the safe default, not a broken screen.
      </p>
      {unconfigured.map((m) => (
        <button
          key={m}
          onClick={() => openToEveryone(m)}
          disabled={opening === m}
          className="rounded border border-warning/60 px-2 py-1 text-xs font-medium hover:bg-warning/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
        >
          {opening === m ? 'Opening…' : `Open ${m} to everyone`}
        </button>
      ))}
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
