'use client';

import { useDealTerms } from '@/hooks/use-terms';
import { useRouter } from 'next/navigation';
import type { Deal } from '@nexus/shared-types';
import { DealForm } from '@/components/deals/deal-form';

export default function NewDealPage() {
  const {singular}=useDealTerms();
  const router = useRouter();

  return (
    <main className="mx-auto max-w-4xl">
      <header className="crm-header mb-3">
        <h1 className="text-2xl font-semibold text-on-surface">New {singular}</h1>
        <p className="text-sm text-on-surface-variant">
          Fill in the required fields and choose a pipeline stage.
        </p>
      </header>

      <DealForm
        title=""
        mode="create"
        onSuccess={(deal: Deal) => router.push(`/deals/${deal.id}`)}
        onCancel={() => router.push('/deals')}
      />
    </main>
  );
}
