'use client';

import { useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';
import { CustomerAccountPicker, type CustomerKind } from '@/components/crm/CustomerAccountPicker';
import { DeskPanel } from './DeskPanel';

export function DeskPriorityReport() {
  const allowed = useAuthStore(s => s.hasPermission('accounts:read') && s.hasPermission('tickets:read'));
  const actor = useAuthStore(s => s.userId);
  const tenant = useAuthStore(s => s.tenantId);
  return allowed ? <AccountReport key={JSON.stringify([actor, tenant])} /> : null;
}

function AccountReport() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CustomerKind>('ORGANIZATION');
  const [account, setAccount] = useState<{ id: string; name: string } | null>(null);
  return (
    <section className="space-y-3 border-t border-outline-variant pt-3 text-sm">
      <button type="button" className="font-semibold text-primary" aria-expanded={open}
        onClick={() => setOpen(!open)}>Live Desk cases by priority</button>
      {open && <>
        <p>Counts include every page for the selected linked requester. CRM-only tickets are excluded.</p>
        <label>Customer type{' '}
          <select value={kind} onChange={e => { setAccount(null); setKind(e.target.value as CustomerKind); }}>
            <option value="ORGANIZATION">Business</option>
            <option value="INDIVIDUAL">Individual</option>
          </select>
        </label>
        <CustomerAccountPicker lookupOnly kind={kind} selected={account?.name ?? ''}
          onPick={row => setAccount(row ? { id: row.id, name: row.name } : null)} />
        {account && <DeskPanel accountId={account.id} deals={[]} reportOnly />}
      </>}
    </section>
  );
}
