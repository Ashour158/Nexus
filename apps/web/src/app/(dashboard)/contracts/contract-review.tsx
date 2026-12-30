'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { apiClients } from '@/lib/api-client';
import type { Contract } from './page';

type Name = (id: string) => string | null | undefined;
type Props = {
  contract: Contract;
  userId: string;
  ownerName: Name;
  accountName: Name;
  onClose: () => void;
  onSigned: () => void;
};

function reviewFields(row: Contract, ownerName: Name, accountName: Name) {
  const lines = Array.isArray(row.lineItems) ? row.lineItems.map(item =>
    [item?.description, item?.quantity + ' × ' + row.currency + ' ' + item?.unitPrice,
      'Discount ' + (item?.discountPercent ?? 0) + '%', 'Tax ' + (item?.taxPercent ?? 0) + '%'].join(' · ')
  ).join('\n') : '';
  return {
    Title: row.name,
    Account: accountName(row.accountId) || 'Account name unavailable',
    Owner: ownerName(row.ownerId) || 'Owner name unavailable',
    Status: row.status,
    Value: row.currency + ' ' + row.totalValue,
    Dates: [row.startDate ?? 'Unspecified', row.endDate ?? 'Unspecified'].join(' – '),
    'Line items': lines || 'None',
    Terms: row.terms || 'None',
    'Important clauses': typeof row.customFields?.importantClauses === 'string' ? row.customFields.importantClauses : 'None',
    Renewal: [row.autoRenew ? 'Automatic' : 'Manual', row.renewalTermDays + ' day term',
      row.renewalNoticeDays + ' days’ notice', row.annualUpliftPct + '% annual uplift'].join(' · '),
  };
}

export function ContractReview({ contract, userId, ownerName, accountName, onClose, onSigned }: Props) {
  // Pin the review to a snapshot. A background register refresh must never
  // change the version underneath a checked confirmation.
  const [current, setCurrent] = useState(contract);
  const [previous, setPrevious] = useState<Contract>();
  const [confirmed, setConfirmed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const client = useQueryClient();
  const path = '/contracts/' + encodeURIComponent(current.id);
  const sign = useMutation({
    mutationFn: () => apiClients.finance.post(path + '/sign', { expectedVersion: current.version }),
    onSuccess: onSigned,
    onError: async (error: Error & { response?: { status?: number } }) => {
      setConfirmed(false);
      if (error.response?.status !== 409) return;
      void client.invalidateQueries({ queryKey: ['contracts'] });
      setBlocked(true);
      try {
        const latest = await apiClients.finance.get<Contract>(path);
        if (latest.id !== current.id || !(latest.version > current.version)) return;
        setPrevious(current);
        setCurrent(latest);
        setBlocked(false);
      } catch {
        // Remain blocked until the reviewer can retrieve a fresh copy.
      }
    },
  });
  const fields = reviewFields(current, ownerName, accountName);
  const before = previous && reviewFields(previous, ownerName, accountName);
  const eligible = ['DRAFT', 'PENDING_SIGNATURE'].includes(current.status)
    && current.ownerId !== userId && current.customFields?.preparedBy !== userId;
  return (
    <Dialog open onOpenChange={open => { if (!open && !sign.isPending) onClose(); }}>
      <DialogContent className="max-w-2xl space-y-4">
        <DialogHeader>
          <DialogTitle>Review {current.contractNumber} · Version {current.version}</DialogTitle>
          <DialogDescription>Signing activates this contract. Check the value, terms and renewal obligations.</DialogDescription>
        </DialogHeader>
        {blocked ? <p role="alert">The contract changed. Close this review and refresh the register to check the latest version.</p>
          : previous && <p role="alert">The contract changed since version {previous.version}. Review the changes before signing.</p>}
        <dl className="space-y-3 text-sm">
          {(Object.keys(fields) as Array<keyof typeof fields>).map(key => {
            const changed = previous && before && (fields[key] !== before[key]
              || (key === 'Account' && previous.accountId !== current.accountId)
              || (key === 'Owner' && previous.ownerId !== current.ownerId)
              || (key === 'Line items' && JSON.stringify(previous.lineItems) !== JSON.stringify(current.lineItems))
              || (key === 'Renewal' && previous.renewalDealId !== current.renewalDealId));
            return <div key={key} className="whitespace-pre-wrap break-words">
              <dt className="font-semibold">{key}{changed && ' (changed)'}</dt>
              {changed && before && <dd className="text-on-surface-variant">Previous · {before[key]}</dd>}
              <dd>{changed && 'Current · '}{fields[key]}</dd>
            </div>;
          })}
        </dl>
        {!eligible ? <p role="alert">You cannot sign this version. Check its status, owner and preparer.</p>
          : !blocked && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={confirmed} disabled={sign.isPending}
              onChange={event => setConfirmed(event.target.checked)} />
            I have reviewed version {current.version}.
          </label>}
        {sign.isError && sign.error.response?.status !== 409 && <p role="alert">{sign.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={sign.isPending}>Close</Button>
          <Button onClick={() => sign.mutate()} disabled={!eligible || blocked || !confirmed || sign.isPending}>
            Sign version {current.version}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
