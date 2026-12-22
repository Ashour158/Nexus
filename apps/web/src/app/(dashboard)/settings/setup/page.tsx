'use client';

import { ReadinessPreview } from '@/components/settings/readiness-preview';
import Link from 'next/link';

import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, Layers, ListChecks, Loader2, Sparkles } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/EmptyState';
import { PermissionDenied } from '@/components/ui/permission-denied';

/**
 * Guided setup.
 *
 * A new tenant arrives with a spreadsheet and a trade. This screen is the whole
 * onboarding path: pick the trade, see exactly what will be created, apply it,
 * then see what was actually created — record by record, from the manifest the
 * apply route returns, not from a success toast.
 *
 * If a step fails the screen shows the partial manifest instead of an error and
 * nothing else: half a template is recoverable, a screen that hides which half
 * landed is not.
 */

interface TemplateSummary {
  id: string;
  name: string;
  nameAr: string;
  description: string;
  fits: string;
  creates: string[];
}

interface Manifest {
  templateId: string;
  steps: Array<{ step: string; status: 'created' | 'reused' | 'failed'; id?: string; error?: string }>;
  created: { pipeline: number; stages: number; modules: number; fields: number; reports: number };
  template?: { id: string; name: string; nameAr: string };
  summary?: string[];
}

function authHeaders(): Record<string, string> {
  const { accessToken, tenantId } = useAuthStore.getState();
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (accessToken) h.Authorization = `Bearer ${accessToken}`;
  if (tenantId) h['x-tenant-id'] = tenantId;
  return h;
}

export default function SetupPage() {
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canConfigurePipeline = useAuthStore(s => Boolean(s.roles?.includes('SUPER_ADMIN')));
  const canApply = hasPermission('settings:update');
  const [selected, setSelected] = useState<string | null>(null);
  const [result, setResult] = useState<Manifest | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const templatesQuery = useQuery<{ data: TemplateSummary[] }>({
    queryKey: ['setup-templates'],
    queryFn: async () => {
      const res = await fetch('/api/setup/apply-template', { headers: authHeaders() });
      if (!res.ok) throw new Error(`Could not load templates (${res.status})`);
      return (await res.json()) as { data: TemplateSummary[] };
    },
  });

  const applyTemplate = useMutation({
    mutationFn: async (templateId: string) => {
      setFailure(null);
      const res = await fetch('/api/setup/apply-template', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ templateId }),
      });
      const body = (await res.json()) as {
        success: boolean;
        data?: Manifest;
        error?: { message?: string };
      };
      // A 502 still carries the manifest of what landed; keep it.
      if (!res.ok) {
        if (body.data) setResult(body.data);
        throw new Error(body.error?.message ?? `Setup failed (${res.status})`);
      }
      setResult(body.data ?? null);
      return body.data;
    },
    onError: (error: Error) => setFailure(error.message),
  });

  const templates = useMemo(() => templatesQuery.data?.data ?? [], [templatesQuery.data]);
  const active = useMemo(() => templates.find((t) => t.id === selected) ?? null, [templates, selected]);

  if (!canApply) {
    return <PermissionDenied permission="settings:update" />;
  }

  if (templatesQuery.isError) {
    return (
      <EmptyState
        title="Setup templates could not be loaded"
        description={(templatesQuery.error as Error).message}
        cta={{ label: 'Retry', onClick: () => void templatesQuery.refetch() }}
      />
    );
  }

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
      <header className="mb-6">
        <h1 className="text-xl font-bold text-on-surface">Guided setup</h1>
        <p className="mt-1 text-sm text-on-surface-variant">
          Pick the trade you are in. Nexus creates the pipeline, the records and the reports that
          trade actually uses, so the first screen you open has your data model in it.
        </p>
      </header>
      {canApply&&<ReadinessPreview/>}

      {templatesQuery.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-3" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-40 animate-pulse rounded-xl bg-surface-container-high" />
          ))}
        </div>
      ) : templates.length === 0 ? (
        <EmptyState
          icon="📦"
          title="No setup templates available"
          description="This build shipped without setup templates. An administrator can create the pipeline and fields by hand under Setup."
        />
      ) : (
        <div
          role="radiogroup"
          aria-label="Setup templates"
          className="grid gap-3 sm:grid-cols-3"
        >
          {templates.map((template) => {
            const isSelected = template.id === selected;
            return (
              <button
                key={template.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => {
                  setSelected(template.id);
                  setResult(null);
                  setFailure(null);
                }}
                className={`rounded-xl border p-4 text-start transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                  isSelected
                    ? 'border-primary bg-primary-container/40'
                    : 'border-outline-variant bg-surface hover:bg-surface-container-low'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-primary" aria-hidden="true" />
                  <span className="text-sm font-semibold text-on-surface">{template.name}</span>
                </span>
                <span className="mt-0.5 block text-xs text-on-surface-variant" lang="ar" dir="rtl">
                  {template.nameAr}
                </span>
                <span className="mt-2 block text-xs text-on-surface-variant">{template.description}</span>
                <span className="mt-2 block text-xs font-medium text-on-surface">{template.fits}</span>
              </button>
            );
          })}
        </div>
      )}

      {active ? (
        <section className="mt-6 rounded-xl border border-outline-variant bg-surface p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-on-surface">
            <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
            What applying “{active.name}” will create
          </h2>
          <ul className="mt-2 space-y-1 text-sm text-on-surface-variant">
            {active.creates.map((line) => (
              <li key={line} className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
                {line}
              </li>
            ))}
          </ul>
          <div className="mt-4 flex items-center gap-3">
            <Button
              onClick={() => applyTemplate.mutate(active.id)}
              isLoading={applyTemplate.isPending}
              disabled={!canConfigurePipeline || applyTemplate.isPending}
            >
              {!canConfigurePipeline ? 'Super administrator required' : applyTemplate.isPending ? 'Applying…' : 'Apply this template'}
            </Button>
            <p className="text-xs text-on-surface-variant">
              Adds configuration to this tenant. Existing records are not changed.
            </p>
          </div>
        </section>
      ) : null}

      {failure ? (
        <div role="alert" className="mt-4 rounded-lg border border-error/30 bg-error/5 p-3 text-sm text-error">
          {failure}
        </div>
      ) : null}

      {result ? (
        <section className="mt-6 rounded-xl border border-outline-variant bg-surface p-4" aria-live="polite">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-on-surface">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
            {failure ? 'Setup incomplete. Retry to resume.' : 'Setup complete. Newly created records'}
          </h2>
          <dl className="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-5">
            {(
              [
                ['Pipelines', result.created.pipeline],
                ['Stages', result.created.stages],
                ['Record types', result.created.modules],
                ['Fields', result.created.fields],
                ['Reports', result.created.reports],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="rounded-lg bg-surface-container-low p-2">
                <dt className="text-xs text-on-surface-variant">{label}</dt>
                <dd className="text-lg font-semibold text-on-surface">{value}</dd>
              </div>
            ))}
          </dl>
          <ul className="mt-3 max-h-56 space-y-1 overflow-y-auto text-xs text-on-surface-variant">
            {result.steps.map((step) => (
              <li key={step.step} className="flex items-center gap-2">
                {step.status !== 'failed' ? (
                  <CheckCircle2 className="h-3 w-3 text-success" aria-hidden="true" />
                ) : (
                  <Loader2 className="h-3 w-3 text-error" aria-hidden="true" />
                )}
                <span className="font-mono">{step.step}</span> {step.status === 'reused' ? 'Already configured' : ''}
                {step.error ? <span className="text-error">— {step.error}</span> : null}
              </li>
            ))}
          </ul>
          {!failure && <Link
            href="/deals"
            className="mt-4 inline-block text-sm font-semibold text-primary underline-offset-4 hover:underline"
          >
            Open the pipeline
          </Link>}
        </section>
      ) : null}
    </main>
  );
}
