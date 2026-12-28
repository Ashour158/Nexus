'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { useContacts } from '@/hooks/use-contacts';
import { useAccounts } from '@/hooks/use-accounts';
import { AssigneePicker } from './assignee-picker';
import { useAuthStore } from '@/stores/auth.store';
import {
  useCreateTicket,
  TICKET_PRIORITIES,
  TICKET_CHANNELS,
  type TicketPriority,
  type TicketChannel,
} from '@/hooks/use-tickets';

interface CreateTicketModalProps {
  handoff?: { memberId: string; campaignId: string; contactId: string; email: string };
  open: boolean;
  onClose: () => void;
  /** When set, navigate to the created ticket's detail page on success. */
  navigateOnCreate?: boolean;
}

const fieldClass =
  'h-9 w-full rounded-lg border bg-transparent px-3 text-sm outline-none focus:border-primary';
const fieldStyle = { borderColor: 'var(--border-color)', color: 'var(--text-primary)' } as const;
const labelClass = 'mb-1 block text-xs font-medium';
const labelStyle = { color: 'var(--text-muted)' } as const;

export function AccountChoice({search,setSearch,accountId,setAccountId}:{
  search:string; setSearch:(value:string)=>void; accountId:string; setAccountId:(value:string)=>void;
}){
  const accounts=useAccounts({search:search.trim()||undefined,limit:50});
  return <>
    <input id="ticket-account" className={fieldClass} placeholder="Search accounts" value={search} onChange={e=>{setSearch(e.target.value);setAccountId('')}}/>
    <select aria-label="Matching accounts" className={fieldClass} disabled={accounts.isFetching || accounts.isError} value={accountId} onChange={e=>setAccountId(e.target.value)}>
      <option value="">{accounts.isError?'Accounts unavailable':'No linked account'}</option>
      {accountId && !accounts.data?.data?.some(a=>a.id===accountId) && <option value={accountId}>Current account</option>}
      {accounts.data?.data?.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
  </>;
}

export function ContactChoice({accountId, contactId, setContactId}: {accountId?: string; contactId: string; setContactId: (value: string)=>void}) {
  const [search, setSearch] = useState('');
  const contacts = useContacts({accountId: accountId || undefined, search: search.trim() || undefined, limit: 50});
  return <div>
    <label className={labelClass} htmlFor="ticket-contact">Contact</label>
    <input id="ticket-contact" className={fieldClass} placeholder="Search contacts" value={search} onChange={e=>setSearch(e.target.value)}/>
    <select aria-label="Matching contacts" className={fieldClass} value={contactId} onChange={e=>setContactId(e.target.value)}>
      <option value="">No linked contact</option>
      {contactId && !contacts.data?.data?.some(c=>c.id===contactId) && <option value={contactId}>Current contact</option>}
      {contacts.data?.data?.map(c=><option key={c.id} value={c.id}>{c.firstName} {c.lastName} {c.email}</option>)}
    </select>
    {contacts.isError && <p role="alert">Contacts unavailable. Ask your administrator for access.</p>}
  </div>;
}

export function CreateTicketModal({ open, onClose, navigateOnCreate = true, handoff }: CreateTicketModalProps) {
  const router = useRouter();
  const submitting = useRef(false);
  useEffect(() => { if (open) submitting.current = false; }, [open]);
  const createTicket = useCreateTicket();
  const canCreate = useAuthStore(s => s.hasPermission('tickets:create'));
  const limited = Boolean(handoff && !canCreate);
  const canAssign = useAuthStore(s => s.hasPermission('tickets:assign'));

  const [contactId, setContactId] = useState('');
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!open) return;
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener('offline', update);
    window.addEventListener('online', update);
    return () => {
      window.removeEventListener('offline', update);
      window.removeEventListener('online', update);
    };
  }, [open]);
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TicketPriority>('MEDIUM');
  const [channel, setChannel] = useState<TicketChannel>('WEB');
  const [requesterEmail, setRequesterEmail] = useState(handoff?.email ?? '');
  const [search,setSearch] = useState('');
  const [accountId, setAccountId] = useState('');
  const [assigneeId, setAssigneeId] = useState('');

  const reset = () => {
    setContactId('');
    setSearch('');
    setSubject('');
    setDescription('');
    setPriority('MEDIUM');
    setChannel('WEB');
    setRequesterEmail('');
    setAccountId('');
    setAssigneeId('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!subject.trim() || submitting.current || createTicket.isPending) return;
    setOffline(!navigator.onLine);
    if (!navigator.onLine) return;
    submitting.current = true;
    createTicket.mutate(
      {
        subject: subject.trim(),
        description: description.trim() || undefined,
        priority,
        channel,
        requesterContactId: contactId || undefined,
        requesterEmail: requesterEmail.trim() || undefined,
        ...(handoff && limited && { campaignHandoff: {campaignId: handoff.campaignId, memberId: handoff.memberId} }),
        ...(handoff && { requesterContactId: handoff.contactId, customFields: { campaignId: handoff.campaignId } }),
        accountId: accountId.trim() || undefined,
        assigneeId: canAssign && assigneeId ? assigneeId : undefined,
      },
      {
        onError: () => { submitting.current = false; },
        onSuccess: (ticket) => {
          reset();
          onClose();
          if (navigateOnCreate && ticket?.id) router.push(`/tickets/${ticket.id}`);
        },
      }
    );
  };

  return (
    <Modal open={open} onClose={onClose} title="New ticket" size="xl">
      <form onSubmit={handleSubmit} className="space-y-4">
        {offline && <p role="alert">You are offline. Your ticket has not been sent. Reconnect and try again.</p>}
        <div>
          <label className={labelClass} style={labelStyle} htmlFor="ticket-subject">
            Subject <span className="text-error">*</span>
          </label>
          <input
            id="ticket-subject"
            className={fieldClass}
            style={fieldStyle}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Brief summary of the issue"
            required
            autoFocus
          />
        </div>

        <div>
          <label className={labelClass} style={labelStyle} htmlFor="ticket-description">
            Description
          </label>
          <textarea
            id="ticket-description"
            className="min-h-[96px] w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:border-primary"
            style={fieldStyle}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Details, steps to reproduce, context…"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label className={labelClass} style={labelStyle} htmlFor="ticket-priority">
              Priority
            </label>
            <select
              id="ticket-priority"
              className={fieldClass}
              style={fieldStyle}
              value={priority}
              onChange={(e) => setPriority(e.target.value as TicketPriority)}
            >
              {TICKET_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p.charAt(0) + p.slice(1).toLowerCase()}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelClass} style={labelStyle} htmlFor="ticket-channel">
              Channel
            </label>
            <select
              id="ticket-channel"
              className={fieldClass}
              style={fieldStyle}
              value={channel}
              onChange={(e) => setChannel(e.target.value as TicketChannel)}
            >
              {TICKET_CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {c.charAt(0) + c.slice(1).toLowerCase()}
                </option>
              ))}
            </select>
          </div>
          <div>
            {handoff && <p className="text-xs">Campaign and requester contact linked</p>}
            <label className={labelClass} style={labelStyle} htmlFor="ticket-requester">
              Requester email
            </label>
            <input
              id="ticket-requester"
              type="email"
              className={fieldClass}
              style={fieldStyle}
              readOnly={Boolean(handoff)}
              value={requesterEmail}
              onChange={(e) => setRequesterEmail(e.target.value)}
              placeholder="customer@example.com"
            />
          </div>
          {!limited && <div>
            <label className={labelClass} style={labelStyle} htmlFor="ticket-account">
              Account
            </label>
            {open && <AccountChoice {...{search,setSearch,accountId}} setAccountId={id => {
              if (id !== accountId) setContactId('');
              setAccountId(id);
            }} />}
            {open && !handoff && <ContactChoice key={accountId} {...{accountId,contactId,setContactId}} />}
            <p className="text-xs">Only shared records appear here. Ask the account owner or administrator to share missing customers.</p>
          </div>}
          {!limited && open && canAssign && <div className="sm:col-span-2">
            <label className={labelClass} style={labelStyle} htmlFor="ticket-assignee">Assignee</label>
            <AssigneePicker id="ticket-assignee" value={assigneeId} onChange={setAssigneeId} />
          </div>}
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              reset();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" isLoading={createTicket.isPending} disabled={offline || !subject.trim()}>
            Create ticket
          </Button>
        </div>
      </form>
    </Modal>
  );
}
