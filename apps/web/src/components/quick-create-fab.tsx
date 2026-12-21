'use client';

import { Plus } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { LogCallModal } from '@/components/crm/LogCallModal';
import { RecordPicker, RelatedRecordPicker, type RelatedRecord } from '@/components/crm/record-picker';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useRouter } from 'next/navigation';
import { leadHandoff, useCreateLead } from '@/hooks/use-leads';
import { useCreateContact } from '@/hooks/use-contacts';
import { useCreateAccount } from '@/hooks/use-accounts';
import { useCreateDeal } from '@/hooks/use-deals';
import { useCreateActivity } from '@/hooks/use-activities';
import { usePipelines, useStages } from '@/hooks/use-pipelines';
import { useAuthStore } from '@/stores/auth.store';
import { contactSchema, dealSchema, leadSchema } from '@/lib/schemas';
import { notify } from '@/lib/toast';

export const quickActions = {
  lead: 'New Lead',
  contact: 'New Contact',
  account: 'New Account',
  deal: 'New Deal',
  task: 'New Task',
  call: 'Log Call',
};
export type QuickAction = keyof typeof quickActions;

export function QuickCreateFab() {
  const [open, setOpen] = useState(false);
  const [modal, setModal] = useState<QuickAction | null>(null);
  const close = useCallback(() => setModal(null), []);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    function dismiss(e: MouseEvent) {
      if (!menu.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', dismiss);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', dismiss);
    };
  }, [open]);

  return (
    <>
      <div className="relative shrink-0" ref={menu}>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-label="New record" title="New record"
          aria-expanded={open} className="grid h-8 w-8 place-items-center rounded-lg bg-primary text-on-primary">
          <Plus size={18} />
        </button>
        {open && (
          <div className="absolute end-0 top-full z-50 mt-2 w-40 rounded-xl border border-outline-variant bg-surface p-1 text-on-surface shadow-modal">
            {(Object.keys(quickActions) as QuickAction[]).map((type) => (
              <button type="button" key={type} className="block w-full rounded px-3 py-2 text-start text-sm hover:bg-surface-container"
                onClick={() => { setOpen(false); setModal(type); }}>
                {quickActions[type]}
              </button>
            ))}
          </div>
        )}
      </div>
      {modal && <QuickCreateDialog type={modal} onClose={close} />}
    </>
  );
}

function Field({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="block text-sm font-medium text-on-surface">
      {label}
      <Input className="mt-1" maxLength={200} {...props} />
    </label>
  );
}

interface DealSelection {
  pipelineId: string;
  stageId: string;
  currency: string;
}

function DealFields({ selection, onChange }: {
  selection: DealSelection;
  onChange: (value: DealSelection) => void;
}) {
  const pipelines = usePipelines();
  const active = (pipelines.data ?? []).filter((p) => p.isActive !== false);
  const stages = useStages(selection.pipelineId);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-sm font-medium" htmlFor="quick-pipeline">Pipeline</label>
          <Combobox
            id="quick-pipeline"
            placeholder="Search pipelines…"
            isLoading={pipelines.isLoading}
            emptyLabel={pipelines.isError ? 'Could not load pipelines' : 'No matching pipelines'}
            options={active.map((p) => ({ id: p.id, label: p.name, sublabel: p.currency }))}
            value={selection.pipelineId}
            onChange={(id) => onChange({
              pipelineId: id ?? '', stageId: '', currency: active.find((p) => p.id === id)?.currency ?? '',
            })}
          />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium" htmlFor="quick-stage">Stage</label>
          <Combobox
            key={selection.pipelineId}
            id="quick-stage"
            placeholder="Search stages…"
            disabled={!selection.pipelineId}
            isLoading={stages.isLoading}
            emptyLabel={stages.isError ? 'Could not load stages' : 'No matching stages'}
            options={(stages.data ?? []).map((stage) => ({ id: stage.id, label: stage.name }))}
            value={selection.stageId}
            onChange={(id) => onChange({ ...selection, stageId: id ?? '' })}
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={selection.currency ? `Amount (${selection.currency})` : 'Amount'} name="amount" type="number" min="0" step="0.01" required />
        <Field label="Expected close date" name="expectedCloseDate" type="date" required />
      </div>
    </>
  );
}

export function QuickCreateDialog({ type, onClose }: { type: QuickAction; onClose: () => void }) {
  const [record, setRecord] = useState<RelatedRecord>({
    relatedToField: type === 'call' ? 'contactId' : 'dealId', relatedToId: '',
  });
  const [deal, setDeal] = useState<DealSelection>({ pipelineId: '', stageId: '', currency: '' });
  const [accountId, setAccountId] = useState('');
  const [contactId, setContactId] = useState('');
  const [error, setError] = useState('');
  const ownerId = useAuthStore((s) => s.userId);
  const qc = useQueryClient();
  const createLead = useCreateLead();
  const router = useRouter();
  const createContact = useCreateContact();
  const createAccount = useCreateAccount();
  const createDeal = useCreateDeal();
  const createTask = useCreateActivity();
  const pending = [createLead, createContact, createAccount, createDeal, createTask].some((m) => m.isPending);
  const close = useCallback(() => {
    if (!pending) onClose();
  }, [pending, onClose]);

  if (type === 'call') {
    return (
      <LogCallModal
        {...{ [record.relatedToField]: record.relatedToId || undefined }}
        disabled={!record.relatedToId}
        onSaved={() => {
          void qc.invalidateQueries({ queryKey: ['activities'] });
          notify.success('Call logged');
        }}
        onClose={onClose}
      >
        <RelatedRecordPicker value={record} onChange={setRecord} />
      </LogCallModal>
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!ownerId) return setError('Sign in to create a record.');
    const data = new FormData(event.currentTarget);
    const read = (key: string) => String(data.get(key) ?? '').trim();
    const common = { ownerId, customFields: {} };
    const name = read('name');
    setError('');
    try {
      if (type === 'lead' || type === 'contact') {
        const person = {
          firstName: read('firstName'), lastName: read('lastName'),
          email: read('email') || undefined, phone: read('phone') || undefined,
        };
        const parsed = (type === 'lead' ? leadSchema : contactSchema).safeParse(person);
        if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the name and email.');
        if (type === 'lead') {
          const lead = await createLead.mutateAsync({
            assignmentMode: read('assignmentMode') === 'manual' ? 'manual' : 'auto',
            country: read('country') || undefined, city: read('city') || undefined,
            ...common, ...person, company: read('company') || undefined, source: 'MANUAL', rating: 'COLD', tags: [],
          });
          if (leadHandoff(lead, ownerId, useAuthStore.getState().isAdmin())) router.push('/leads');
        } else {
          if (!accountId) return setError('Choose an account.');
          await createContact.mutateAsync({ ...common, ...person, accountId, tags: [] });
        }
      } else if (type === 'account') {
        if (!name) return setError('Enter an account name.');
        await createAccount.mutateAsync({
          ...common, name, accountKind: read('accountKind') === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'ORGANIZATION', type: 'PROSPECT', tier: 'SMB', status: 'ACTIVE', currency: read('currency').toUpperCase(), tags: [],
        });
        notify.success('Account created');
      } else if (type === 'deal') {
        if (!accountId) return setError('Choose an account.');
        if (!read('amount')) return setError('Enter an amount.');
        const parsed = dealSchema.safeParse({ ...deal, name, amount: read('amount'), expectedCloseDate: read('expectedCloseDate') });
        if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the deal details.');
        await createDeal.mutateAsync({
          ...common, ...parsed.data, accountId, currency: deal.currency,
          expectedCloseDate: new Date(parsed.data.expectedCloseDate).toISOString(),
          contactIds: contactId ? [contactId] : [], tags: [],
        });
      } else if (type === 'task') {
        const subject = read('subject');
        if (!subject || !record.relatedToId) return setError('Enter a subject and choose a related record.');
        await createTask.mutateAsync({
          ...common, type: 'TASK', subject, priority: 'NORMAL',
          dueDate: read('dueDate') ? new Date(read('dueDate')).toISOString() : undefined,
          [record.relatedToField]: record.relatedToId,
        });
        notify.success('Task created');
      }
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save. Try again.');
    }
  }

  return (
    <Dialog open onOpenChange={close}>
      <DialogContent className="text-on-surface">
        <DialogTitle>{quickActions[type]}</DialogTitle>
        <DialogDescription className="sr-only">Enter details to create a {type}.</DialogDescription>
        <form onSubmit={submit} className="mt-4 space-y-4">
          <fieldset disabled={pending} className="min-w-0 space-y-3">
            {(type === 'lead' || type === 'contact') && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="First name" name="firstName" maxLength={100} required />
                  <Field label="Last name" name="lastName" maxLength={100} required />
                </div>
                <Field label="Email (optional)" type="email" name="email" />
                <Field label="Phone (optional)" type="tel" name="phone" maxLength={30} />
                {type === 'lead' && <>
                  <Field label="Company (optional)" name="company" />
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Country" name="country" maxLength={100} />
                    <Field label="City" name="city" maxLength={100} />
                  </div>
                  <label className="block text-sm">Assignment
                    <select name="assignmentMode" className="mt-1 block w-full rounded-md border border-outline-variant bg-surface p-2">
                      <option value="auto">Auto-route</option>
                      <option value="manual">Assign to me</option>
                    </select>
                  </label>
                </>}
              </>
            )}
            {type === 'account' && (
              <>
                <label className="block text-sm font-medium">Customer kind
                  <select className="block w-full rounded-md border border-outline-variant bg-surface p-2" name="accountKind">
                    <option value="ORGANIZATION">Organization</option>
                    <option value="INDIVIDUAL">Individual</option>
                  </select>
                </label>
                <Field label="Account name" name="name" required />
                <Field label="Currency" name="currency" required defaultValue="USD" pattern="[A-Za-z]{3}" maxLength={3} />
              </>
            )}
            {type === 'deal' && <Field label="Deal name" name="name" required />}
            {(type === 'deal' || type === 'contact') && (
              <RecordPicker field="accountId" value={accountId} onChange={(id) => {
                setAccountId(id);
                setContactId('');
              }} />
            )}
            {type === 'deal' && (
              <>
                {accountId && <RecordPicker key={accountId} field="contactId" label="Contact (optional)" accountId={accountId} value={contactId} onChange={setContactId} />}
                <DealFields selection={deal} onChange={setDeal} />
              </>
            )}
            {type === 'task' && (
              <>
                <Field label="Subject" name="subject" required />
                <Field label="Due date (optional)" name="dueDate" type="datetime-local" />
                <RelatedRecordPicker value={record} onChange={setRecord} />
              </>
            )}
          </fieldset>
          {error && <p role="alert" className="text-sm text-error">{error}</p>}
          <DialogFooter>
            <Button variant="secondary" onClick={close} disabled={pending}>Cancel</Button>
            <Button type="submit" isLoading={pending}>Create</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
