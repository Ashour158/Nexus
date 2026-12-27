'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useReportingCurrency, useCompany } from '@/hooks/use-org';
import { useAccounts } from '@/hooks/use-accounts';
import { usePipelines } from '@/hooks/use-pipelines';
import { useUsers } from '@/hooks/use-users';
import Link from 'next/link';
import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, Circle, X } from 'lucide-react';
import { useOnboarding } from '@/hooks/use-onboarding';

/**
 * Dashboard entry point for the first-run Onboarding Wizard (PC-20 / LR-01).
 *
 * Reads real, persisted onboarding state from `/api/onboarding` (per tenant).
 * Each item maps to a wizard step id and deep-links into `/onboarding`. The card
 * hides once onboarding is marked complete server-side, or when the user
 * dismisses it locally for this browser.
 */

interface ChecklistItem {
  /** Matches a step id persisted by the wizard. */
  id: string;
  label: string;
  description: string;
}

const ITEMS: ChecklistItem[] = [
  { id: 'profile', label: 'Set up your company profile', description: 'Name and industry' },
  { id: 'pipeline', label: 'Create your first pipeline', description: 'Model your sales process' },
  { id: 'team', label: 'Invite a teammate', description: 'Collaborate with your team' },
  { id: 'import', label: 'Add or import customers', description: 'Create your first account or import existing accounts' },
];

export function OnboardingChecklist() {
  const uiLabel = useWorkspaceLabel();
  const { data: state, isLoading, refetch } = useOnboarding();
  const [dismissed, setDismissed] = useState(false);


  // Hide while loading, once onboarding is complete server-side, or if dismissed.
  if (isLoading || dismissed || !state) return null;
  if (state.personal && !state.personal.activatedAt) {
    const label = state.personal.role.includes('MANAGER') ? 'Complete a team coaching follow-up'
      : state.personal.role.includes('SUPPORT') ? 'Complete a customer check-in' : 'Complete your first follow-up';
    return <section className="mb-5 flex flex-wrap items-center gap-4 rounded-lg border border-outline-variant bg-surface p-4">
      <div className="flex-1"><h2 className="text-sm font-semibold">{uiLabel(label)}</h2>
        <p className="text-xs text-on-surface-variant">{state.personal.available
          ? 'Open Activities, choose a task assigned to you and mark it complete.'
          : 'We could not verify your activities. Check your access and try again.'}</p></div>
      <Link className="text-sm font-medium text-primary" href="/activities">{uiLabel("Open activities")}</Link>
      <button type="button" className="text-sm" onClick={() => void refetch()}>{uiLabel("Check progress")}</button>
      <button type="button" aria-label={uiLabel("Dismiss checklist")} onClick={() => setDismissed(true)}><X size={16} /></button>
    </section>;
  }
  if (!state.canManage) return null;
  return <>
    <CurrencyReadiness />
    {!state.completed && <WorkspaceProgress saved={state.steps} setDismissed={setDismissed} />}
  </>;
}

function CurrencyReadiness() {
  const currency = useReportingCurrency();
  if (currency.isPending || (currency.data && !currency.isError)) return null;
  return <p role="status" className="mb-4 rounded-lg border p-4 text-sm">
    {currency.isError ? 'The reporting currency could not be verified.' : 'Confirm a reporting currency to enable team forecasts.'}
    {' '}<Link className="underline" href="/settings/currencies">Review currency setup</Link>
  </p>;
}

function WorkspaceProgress({ saved, setDismissed }: { saved: Record<string, boolean>; setDismissed: (value: boolean) => void }) {
  const uiLabel = useWorkspaceLabel();
  const [collapsed, setCollapsed] = useState(false);
  const company = useCompany();
  const pipelines = usePipelines();
  const team = useUsers({ limit: 2 });
  const accounts = useAccounts({ limit: 1 });
  const checks = [company, pipelines, team, accounts];
  if (checks.some(check => check.isLoading)) return null;
  if (checks.some(check => check.isError)) return <Link href="/onboarding">{uiLabel("Unable to verify setup progress. Review setup")}</Link>;
  const steps: Record<string, boolean> = {
    profile: !!(saved.profile || (company.data?.name && company.data.industry)),
    pipeline: !!company.reporting.data && !company.reporting.isError && !!(saved.pipeline || pipelines.data?.length),
    team: !!(saved.team || (team.data?.total ?? 0) > 1),
    import: !!(saved.import || accounts.data?.total),
  };
  const completedCount = ITEMS.filter(i => steps[i.id]).length;
  if (completedCount === ITEMS.length) return null;
  const progress = Math.round(completedCount / ITEMS.length * 100);

  return (
    <div className="mb-6 overflow-hidden rounded-xl border border-primary/40 bg-surface shadow-sm">
      <div
        className="flex cursor-pointer items-center justify-between px-5 py-4 transition-colors hover:bg-primary-container/30"
        onClick={() => setCollapsed((c) => !c)}
      >
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary text-sm font-bold text-white">
            {progress}%
          </div>
          <div>
            <p className="text-sm font-semibold text-on-surface">{uiLabel("Get started with NEXUS")}</p>
            <p className="text-xs text-on-surface-variant">
              {completedCount} {uiLabel("of")} {ITEMS.length} {uiLabel("steps completed")}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/onboarding"
            onClick={(e) => e.stopPropagation()}
            className="hidden rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-white hover:bg-primary sm:inline-block"
          >
            {uiLabel(completedCount > 0 ? 'Resume setup' : 'Start setup')}
          </Link>
          {collapsed ? (
            <ChevronDown className="h-4 w-4 text-on-surface-variant" />
          ) : (
            <ChevronUp className="h-4 w-4 text-on-surface-variant" />
          )}
          <button
            onClick={(e) => {
              e.stopPropagation();
              setDismissed(true);
            }}
            className="rounded-md p-1 transition-colors hover:bg-surface-container-high"
            aria-label={uiLabel("Dismiss checklist")}
          >
            <X className="h-4 w-4 text-on-surface-variant" />
          </button>
        </div>
      </div>

      <div className="h-1 bg-surface-container-high">
        <div className="h-full bg-primary transition-all duration-500" style={{ width: `${progress}%` }} />
      </div>

      {!collapsed ? (
        <div className="divide-y divide-outline-variant">
          {ITEMS.map((item) => {
            const done = !!steps[item.id];
            return (
              <Link
                key={item.id}
                href="/onboarding"
                className="flex items-start gap-3 px-5 py-3 transition-colors hover:bg-surface-container-low"
              >
                <span className="mt-0.5 flex-shrink-0">
                  {done ? (
                    <CheckCircle2 className="h-5 w-5 text-primary" />
                  ) : (
                    <Circle className="h-5 w-5 text-outline" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <span
                    className={`text-sm font-medium ${
                      done ? 'text-on-surface-variant line-through' : 'text-on-surface'
                    }`}
                  >
                    {uiLabel(item.label)}
                  </span>
                  <p className="mt-0.5 text-xs text-on-surface-variant">{uiLabel(item.description)}</p>
                </div>
              </Link>
            );
          })}
          <div className="px-5 py-3">
            <button
              onClick={() => setDismissed(true)}
              className="text-xs text-on-surface-variant hover:text-on-surface-variant"
            >
              {uiLabel("Skip for now")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
