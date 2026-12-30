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
  fullPage?: boolean;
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
  const [page,setPage] = useState(1);
  const accounts=useAccounts({page,search:search.trim()||undefined,limit:50});
  return <>
    <input id="ticket-account" className={fieldClass} placeholder="Search accounts" value={search} onChange={e=>{setSearch(e.target.value);setPage(1);setAccountId('')}}/>
    <select aria-label="Matching accounts" className={fieldClass} disabled={accounts.isFetching || accounts.isError} value={accountId} onChange={e=>setAccountId(e.target.value)}>
      <option value="">{accounts.isError?'Accounts unavailable':'No linked account'}</option>
      {accountId && !accounts.data?.data?.some(a=>a.id===accountId) && <option value={accountId}>Current account</option>}
      {accounts.data?.data?.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
    <PickerPages page={page} pages={accounts.data?.totalPages} set={value=>{setPage(value);setAccountId('')}} busy={accounts.isFetching}/>
  </>;
}

function PickerPages({page,pages,set,busy}:{page:number;pages?:number;set:(page:number)=>void;busy:boolean}) {
  if (page===1 && (pages ?? 1)<=1) return null;
  return <div className="flex gap-3 py-1 text-xs">
    <button type="button" disabled={busy || page<=1} onClick={()=>set(page-1)}>Previous</button>
    <span>Page {page}</span>
    <button type="button" disabled={busy || page>=(pages??1)} onClick={()=>set(page+1)}>Next</button>
  </div>;
}

export function ContactChoice({accountId, contactId, setContactId, onEmail}: {onEmail?:(value:string)=>void; accountId?: string; contactId: string; setContactId: (value: string)=>void}) {
  const [search, setSearch] = useState('');
  const [page,setPage] = useState(1);
  const contacts = useContacts({page, accountId: accountId || undefined, search: search.trim() || undefined, limit: 50});
  return <div>
    <label className={labelClass} htmlFor="ticket-contact">Contact</label>
    <input id="ticket-contact" className={fieldClass} placeholder="Search contacts" value={search} onChange={e=>{setPage(1);setSearch(e.target.value);if(contactId){setContactId('');onEmail?.('')}}}/>
    <select aria-label="Matching contacts" className={fieldClass} disabled={contacts.isFetching || contacts.isError} value={contactId} onChange={e=>{
      setContactId(e.target.value);
      onEmail?.(contacts.data?.data.find(row=>row.id===e.target.value)?.email ?? '');
    }}>
      <option value="">No linked contact</option>
      {contactId && !contacts.data?.data?.some(c=>c.id===contactId) && <option value={contactId}>Current contact</option>}
      {contacts.data?.data?.filter(c=>c.isActive!==false).map(c=><option key={c.id} value={c.id}>{c.firstName} {c.lastName} {c.email}</option>)}
    </select>
    <PickerPages page={page} pages={contacts.data?.totalPages} busy={contacts.isFetching}
      set={value=>{setPage(value);if(contactId){setContactId('');onEmail?.('')}}}/>
    {contacts.isError && <p role="alert">Contacts unavailable. Ask your administrator for access.</p>}
  </div>;
}

export function CreateTicketModal({ open, onClose, navigateOnCreate = true, handoff, fullPage=false }: CreateTicketModalProps) {
  const router = useRouter();
  const submitting = useRef(false);
  useEffect(() => { if (open) submitting.current = false; }, [open]);
  const createTicket = useCreateTicket();
  const canCreate = useAuthStore(s => s.hasPermission('tickets:create'));
  const accountsAllowed = useAuthStore(s => s.hasPermission('accounts:read'));
  const contactsAllowed = useAuthStore(s => s.hasPermission('contacts:read'));
  const [category,setCategory] = useState('');
  const [impact,setImpact] = useState('');
  const [tags,setTags] = useState('');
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
    setCategory('');setImpact('');setTags('');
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
        description: [description.trim(),impact.trim() && 'Business impact: '+impact.trim()].filter(Boolean).join('\n\n') || undefined,
        ...(category && {type:category}),
        ...(tags.trim() && {tags:[...new Set(tags.split(',').map(tag=>tag.trim()).filter(Boolean))]}),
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
          if (!fullPage || !navigateOnCreate || !ticket?.id) onClose();
          if (navigateOnCreate && ticket?.id) router.push(`/tickets/${encodeURIComponent(ticket.id)}`);
        },
      }
    );
  };

  const form = (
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

        {fullPage && <div className="grid gap-4 sm:grid-cols-2">
          <label className={labelClass}>Request type
            <select className={fieldClass} value={category} onChange={e=>setCategory(e.target.value)}>
              <option value="">Select type</option>
              {['Incident','Service request','Question','Complaint','Return','Billing'].map(type=><option key={type}>{type}</option>)}
            </select>
          </label>
          <label className={labelClass}>Tags, separated by commas
            <input className={fieldClass} value={tags} maxLength={350} onChange={e=>setTags(e.target.value)}/>
          </label>
          <label className={labelClass+' sm:col-span-2'}>Business impact
            <input className={fieldClass} value={impact} maxLength={400} onChange={e=>setImpact(e.target.value)}
              placeholder="Who is affected, which service is blocked, and is there a workaround?"/>
          </label>
          <h2 className="border-t border-outline-variant pt-4 font-semibold sm:col-span-2">Requester and routing</h2>
        </div>}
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
            {(!fullPage || accountsAllowed) && <><label className={labelClass} style={labelStyle} htmlFor="ticket-account">
              Account
            </label>
            {open && <AccountChoice {...{search,setSearch,accountId}} setAccountId={id => {
              if (id !== accountId) {if (contactId) setRequesterEmail('');setContactId('');}
              setAccountId(id);
            }} />}
            </>}
            {open && !handoff && (!fullPage || contactsAllowed) && <ContactChoice key={accountId} onEmail={setRequesterEmail} {...{accountId,contactId,setContactId}} />}
            <p className="text-xs">Only shared records appear here. Ask the account owner or administrator to share missing customers.</p>
          </div>}
          {!limited && open && canAssign && <div className="sm:col-span-2">
            <label className={labelClass} style={labelStyle} htmlFor="ticket-assignee">Assignee</label>
            <AssigneePicker id="ticket-assignee" value={assigneeId} onChange={setAssigneeId} />
          </div>}
        </div>

        {fullPage && <p className="text-sm text-on-surface-variant">{assigneeId
          ? 'The selected owner overrides automatic assignment. Queue rules still apply.'
          : 'The channel and priority determine the queue. Without a matching assignment rule or available agent, this ticket may remain unassigned.'}</p>}
        {createTicket.isError && <p role="alert">Ticket creation was not confirmed. Check the ticket register before retrying.</p>}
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
  );
  return fullPage ? form : <Modal open={open} onClose={onClose} title="New ticket" size="xl">{form}</Modal>;
}
