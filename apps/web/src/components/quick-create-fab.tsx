'use client';

import { Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useCreateLead } from '@/hooks/use-leads';
import { useCreateContact } from '@/hooks/use-contacts';
import { useCreateAccount } from '@/hooks/use-accounts';
import { useCreateDeal } from '@/hooks/use-deals';
import { useAuthStore } from '@/stores/auth.store';
import { contactSchema, dealSchema, leadSchema } from '@/lib/schemas';
import { notify } from '@/lib/toast';

type ModalType = 'lead' | 'contact' | 'account' | 'deal' | null;

export function QuickCreateFab(): ReactElement {
  const [open, setOpen] = useState(false);
  const [modal, setModal] = useState<ModalType>(null);
  const userId = useAuthStore((s) => s.userId) ?? '';
  const qc = useQueryClient();
  const createLead = useCreateLead();
  const createContact = useCreateContact();
  const createAccount = useCreateAccount();
  const createDeal = useCreateDeal();

  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open && !modal) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setModal(null);
        setOpen(false);
      }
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
  }, [open, modal]);

  return (
    <>
      <div className="relative shrink-0" ref={menu}>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-label="New record" title="New record"
          aria-expanded={open} className="grid h-8 w-8 place-items-center rounded-lg bg-primary text-on-primary">
          <Plus size={18} />
        </button>
        {open && (
          <div className="absolute end-0 top-full z-50 mt-2 w-40 rounded-xl border border-outline-variant bg-surface p-1 shadow-modal max-md:fixed max-md:inset-x-2 max-md:top-12 max-md:w-auto">
            {(['lead', 'contact', 'account', 'deal'] as const).map((type) => (
              <button type="button" key={type} className="block w-full rounded px-3 py-2 text-start text-sm hover:bg-surface-container"
                onClick={() => { setOpen(false); setModal(type); }}>
                New {type}
              </button>
            ))}
          </div>
        )}
      </div>

      {modal === 'lead' ? (
        <SimpleModal title="Create Lead" onClose={() => setModal(null)} onSubmit={async (v) => {
          const parsed = leadSchema.safeParse({
            firstName: v.name,
            lastName: 'Lead',
            email: '',
            company: '',
            source: 'MANUAL',
          });
          if (!parsed.success) {
            notify.error('Validation error', parsed.error.issues[0]?.message);
            return;
          }
          await createLead.mutateAsync({
            firstName: parsed.data.firstName,
            lastName: 'Lead',
            ownerId: userId,
            source: 'MANUAL',
            rating: 'COLD',
            customFields: {},
            tags: [],
          });
          await qc.invalidateQueries({ queryKey: ['leads'] });
          setModal(null);
        }} />
      ) : null}

      {modal === 'contact' ? (
        <SimpleModal title="Create Contact" onClose={() => setModal(null)} onSubmit={async (v) => {
          const parsed = contactSchema.safeParse({
            firstName: v.name,
            lastName: 'Contact',
            email: '',
            phone: '',
            jobTitle: '',
          });
          if (!parsed.success) {
            notify.error('Validation error', parsed.error.issues[0]?.message);
            return;
          }
          await createContact.mutateAsync({
            firstName: parsed.data.firstName,
            lastName: 'Contact',
            accountId: v.idOrRef || 'acct-preview',
            ownerId: userId,
            customFields: {},
            tags: [],
          });
          await qc.invalidateQueries({ queryKey: ['contacts'] });
          setModal(null);
        }} includeRefs />
      ) : null}

      {modal === 'account' ? (
        <SimpleModal title="Create Account" onClose={() => setModal(null)} onSubmit={async (v) => {
          await createAccount.mutateAsync({
            name: v.name,
            ownerId: userId,
            type: 'PROSPECT',
            tier: 'SMB',
            status: 'ACTIVE',
            currency: 'USD',
            customFields: {},
            tags: [],
          });
          await qc.invalidateQueries({ queryKey: ['accounts'] });
          setModal(null);
        }} />
      ) : null}

      {modal === 'deal' ? (
        <SimpleModal title="Create Deal" onClose={() => setModal(null)} onSubmit={async (v) => {
          const parsed = dealSchema.safeParse({
            name: v.name,
            amount: 0,
            expectedCloseDate: new Date().toISOString().slice(0, 10),
            stageId: v.thirdRef,
            pipelineId: v.secondRef,
          });
          if (!parsed.success) {
            notify.error('Validation error', parsed.error.issues[0]?.message);
            return;
          }
          await createDeal.mutateAsync({
            name: parsed.data.name,
            ownerId: userId,
            accountId: v.idOrRef,
            pipelineId: parsed.data.pipelineId,
            stageId: parsed.data.stageId,
            currency: 'USD',
            amount: parsed.data.amount,
            expectedCloseDate: `${parsed.data.expectedCloseDate}T00:00:00.000Z`,
            contactIds: [],
            customFields: {},
            tags: [],
          });
          await qc.invalidateQueries({ queryKey: ['deals'] });
          setModal(null);
        }} includeRefs />
      ) : null}
    </>
  );
}

function SimpleModal({
  title,
  onClose,
  onSubmit,
  includeRefs = false,
}: {
  title: string;
  onClose: () => void;
  onSubmit: (values: { name: string; idOrRef: string; secondRef: string; thirdRef: string }) => Promise<void>;
  includeRefs?: boolean;
}) {
  const [name, setName] = useState('');
  const [idOrRef, setIdOrRef] = useState('');
  const [secondRef, setSecondRef] = useState('');
  const [thirdRef, setThirdRef] = useState('');
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-on-surface/40 p-0 md:items-center md:p-4">
      <form
        className="max-h-[90vh] w-full space-y-3 overflow-y-auto rounded-t-2xl bg-surface p-4 md:max-w-md md:rounded-2xl"
        onSubmit={(e) => {
          e.preventDefault();
          void onSubmit({ name, idOrRef, secondRef, thirdRef });
        }}
      >
        <div className="flex justify-center pb-1 pt-1 md:hidden">
          <div className="h-1 w-10 rounded-full bg-outline-variant" />
        </div>
        <h3 className="text-lg font-semibold">{title}</h3>
        <input className="h-9 w-full rounded border border-outline-variant px-3 text-sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" />
        {includeRefs ? (
          <>
            <input className="h-9 w-full rounded border border-outline-variant px-3 text-sm" value={idOrRef} onChange={(e) => setIdOrRef(e.target.value)} placeholder="Account ID" />
            <input className="h-9 w-full rounded border border-outline-variant px-3 text-sm" value={secondRef} onChange={(e) => setSecondRef(e.target.value)} placeholder="Pipeline ID" />
            <input className="h-9 w-full rounded border border-outline-variant px-3 text-sm" value={thirdRef} onChange={(e) => setThirdRef(e.target.value)} placeholder="Stage ID" />
          </>
        ) : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="rounded border border-outline-variant px-3 py-1.5 text-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="rounded bg-primary px-3 py-1.5 text-sm text-on-primary">Create</button>
        </div>
      </form>
    </div>
  );
}
