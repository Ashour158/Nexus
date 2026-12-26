'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { CallButton } from './call-button';
import { LogCallModal } from './LogCallModal';
import { ComposeEmailButton } from '@/components/communications/ComposeEmailButton';
import { Button } from '@/components/ui/button';
import { useLead } from '@/hooks/use-leads';
import { useAccount } from '@/hooks/use-accounts';
import { useContact } from '@/hooks/use-contacts';
import { useDeal } from '@/hooks/use-deals';
import { notify } from '@/lib/toast';

export interface OutreachTarget {
  leadId?: string | null;
  contactId?: string | null;
  dealId?: string | null;
  accountId?: string | null;
  threadId?: string;
  email?: string;
  emailSubject?: string;
  cadenceExecutionId?: string;
  emailBody?: string;
}

export function OutreachActions({ target }: { target: OutreachTarget }) {
  const [logging, setLogging] = useState(false);
  const qc = useQueryClient();
  const contact = useContact(target.contactId || '');
  const lead = useLead(target.leadId || '');
  const deal = useDeal(target.dealId || '');
  const unavailableDeal = deal.isError || deal.isPlaceholderData;
  const account = useAccount(target.contactId || target.leadId || unavailableDeal ? '' : target.accountId || deal.data?.accountId || '');
  if (unavailableDeal || contact.isError || contact.isPlaceholderData || lead.isError || lead.isPlaceholderData ||
    account.isError || account.isPlaceholderData) return null;
  const recipient = contact.data ?? lead.data;
  const waiting = Boolean((target.contactId || target.leadId) && !recipient);
  const blocked = waiting || Boolean(recipient && 'doNotContact' in recipient && recipient.doNotContact);
  const ids = { leadId: target.leadId || undefined, contactId: target.contactId || undefined,
    accountId: target.accountId || undefined, dealId: target.dealId || undefined };
  const entityType = ids.contactId ? 'contact' : ids.leadId ? 'lead' : ids.dealId ? 'deal' : ids.accountId ? 'account' : 'thread';
  const entityId = ids.contactId || ids.leadId || ids.dealId || ids.accountId || target.threadId || '';
  const email = target.email || recipient?.email || account.data?.email;
  const phone = recipient?.phone || account.data?.phone;
  return (
    <div className="space-y-2 px-4 py-3">
      {recipient && <Link href={'/' + entityType + 's/' + entityId} className="text-sm font-semibold text-primary hover:underline">
        {recipient.firstName} {recipient.lastName}
      </Link>}
      <div className="flex flex-wrap items-center gap-2">
        <CallButton {...ids} key={phone} defaultNumber={phone} disabled={blocked || contact.data?.doNotCall}
          disabledReason={waiting ? 'Record unavailable' : 'Calling disabled by record preferences'} />
        <Button variant="secondary" onClick={() => setLogging(true)}>Log Call</Button>
        <ComposeEmailButton key={email} entityType={entityType} entityId={entityId} to={email}
          cadenceExecutionId={target.cadenceExecutionId} initialSubject={target.emailSubject} initialBody={target.emailBody} threadId={target.threadId}
          disabled={blocked || contact.data?.doNotEmail} disabledReason={waiting ? 'Record unavailable' : 'Email disabled by record preferences'} />
      </div>
      {logging && <LogCallModal {...ids} onClose={() => setLogging(false)}
        onSaved={() => { void qc.invalidateQueries({ queryKey: ['activities'] }); notify.success('Call logged'); }} />}
    </div>
  );
}
