'use client';

import { GitBranch } from 'lucide-react';
import { CRMPageHeader } from '@/components/ui/crm';
import { PipelineClient } from './pipeline-client';

export default function PipelineManagementPage() {
  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
      <CRMPageHeader
        eyebrow="Sales"
        icon={GitBranch}
        title="Pipeline Management"
        description="Manage stage order, probabilities and overdue thresholds for each pipeline."
      />

      <PipelineClient />
    </div>
  );
}
