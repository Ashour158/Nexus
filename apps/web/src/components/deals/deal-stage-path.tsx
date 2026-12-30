'use client';

import { useContext } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';

import type { Deal } from '@nexus/shared-types';
import { useStages } from '@/hooks/use-pipelines';
import { cn } from '@/lib/cn';

/** The path is informational. Stage changes still use the authorized move flow. */
export function DealStagePath({ deal, fallback }: { deal: Deal; fallback: string }) {
  const query = useStages(deal.pipelineId);
  const arabic = useContext(NavigationLocale) === 'ar';
  const stages = [...(query.data ?? [])].sort((a, b) => a.order - b.order);
  const current = stages.findIndex((stage) => stage.id === deal.stageId);
  return (
    <section className="rounded-xl border border-outline-variant bg-surface p-3 shadow-card" aria-label={arabic ? 'تقدم الصفقة' : 'Deal progress'}>
      {current < 0 ? (
        <p className="font-medium">{arabic ? 'المرحلة' : 'Stage'} · {fallback}</p>
      ) : (
        <ol className="deal-path">
          {stages.map((stage, index) => (
            <li key={stage.id} aria-current={index === current ? 'step' : undefined}
              className={cn('text-center text-xs font-semibold',
                index === current ? 'bg-[#104b87] text-white' :
                index < current ? 'bg-[#207955] text-white' : 'bg-surface-container-high text-on-surface-variant')}>
              <span>{stage.name}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
