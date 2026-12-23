import { DealAccountLink } from '@/components/deals/deal-handoff';
import Link from 'next/link';
import type { Deal, Stage } from '@nexus/shared-types';
import type { UserRef } from '@/hooks/use-users';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { formatCurrency, formatDate } from '@/lib/format';

export function DealPreview({ deal, stages, owners, onClose }: {
  deal?: Deal;
  stages: Stage[];
  owners: UserRef[];
  onClose: () => void;
}) {
  if (!deal) return null;
  const owner = owners.find((user) => user.id === deal.ownerId);
  const fields = [
    ['Stage', stages.find((stage) => stage.id === deal.stageId)?.name],
    ['Owner', owner && ([owner.firstName, owner.lastName].filter(Boolean).join(' ') || owner.email)],
    ['Expected close', deal.expectedCloseDate && formatDate(deal.expectedCloseDate)],
    ['Probability', deal.probability != null && `${deal.probability}%`],
    ['Forecast', deal.forecastCategory],
    ['Last updated', deal.updatedAt && formatDate(deal.updatedAt)],
  ];
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="fixed inset-y-0 end-0 max-h-full max-w-md rounded-none p-5">
        <DialogTitle className="pe-8">{deal.name}</DialogTitle>
        <DialogDescription className="mt-1">{formatCurrency(deal.amount, deal.currency)} · {deal.status}</DialogDescription>
        <dl className="my-5 divide-y divide-outline-variant border-y border-outline-variant">
          {fields.map(([label, value]) => (
            <div key={String(label)} className="flex justify-between gap-3 py-3">
              <dt className="text-on-surface-variant">{label}</dt>
              <dd className="text-end font-medium">{value || '—'}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap items-center gap-4">
          <Link href={`/deals/${deal.id}`} className="rounded-lg bg-primary px-3 py-2 font-semibold text-on-primary">Open deal</Link>
          {deal.accountId && <DealAccountLink accountId={deal.accountId} preview />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
