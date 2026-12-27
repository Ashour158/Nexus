'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { CallButton } from './call-button';
import { LogCallModal } from './LogCallModal';
import { ComposeEmailButton } from '@/components/communications/ComposeEmailButton';
import { Button } from '@/components/ui/button';
import { useLead } from '@/hooks/use-leads';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useRecordVisibility } from '@/hooks/use-record-visibility';
import { recordUnavailable } from '@/lib/finance-read';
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
  const label = useWorkspaceLabel();
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const roles = useAuthStore(s => s.roles);
  const permissions = useAuthStore(s => s.permissions);
  const [logging, setLogging] = useState(false);
  const qc = useQueryClient();
  const contact = useContact(target.contactId || '');
  const lead = useLead(target.leadId || '');
  const deal = useDeal(target.dealId || '');
  const unavailableDeal = deal.isError || deal.isPlaceholderData;
  // A call or deal may remain visible after its linked account is reassigned.
  // Never request customer contact details until the account itself is readable.
  const accountId = target.contactId || target.leadId || unavailableDeal ? '' : target.accountId || deal.data?.accountId || '';
  const access = useRecordVisibility('accounts', accountId);
  const account = useQuery({
    queryKey: ['accounts', 'detail', access.readableId, 'outreach', tenant, user, roles, permissions],
    enabled: Boolean(access.readableId),
    gcTime: 0,
    refetchOnMount: 'always',
    retry: false,
    queryFn: async ({signal}) => {
      const {email, phone} = await apiClients.accounts.get<{email?: string; phone?: string}>(
        '/accounts/' + access.readableId, {signal, quietAccessDenied: true});
      return {email, phone};
    },
  });
  if (accountId && access.failed) {
    return <Button variant="secondary" onClick={() => void access.retry()}>{label('Retry account access')}</Button>;
  }
  if (accountId && access.readableId && account.isError && !recordUnavailable(account.error)) {
    return <Button variant="secondary" onClick={() => void account.refetch()}>{label('Retry account details')}</Button>;
  }
  if (accountId && (!access.readableId || account.isFetching || account.isError)) {
    return <p role="status" className="px-4 py-3 text-sm">{access.pending || account.isFetching ? label('Checking account access…') : label('Account unavailable in your scope')}</p>;
  }
  if (unavailableDeal || contact.isError || contact.isPlaceholderData || lead.isError || lead.isPlaceholderData ||
    account.isError || account.isPlaceholderData) return null;
  const recipient = contact.data ?? lead.data;
  const waiting = Boolean(((target.contactId || target.leadId) && !recipient) || (accountId && !account.data));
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
