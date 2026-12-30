'use client';

import { useExpiryDraft } from '@/hooks/use-expiry-draft';
import { apiClients } from '@/lib/api-client';
import { useTerm } from '@/hooks/use-terms';
import { RecordFields } from '@/components/crm/record-fields';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useRef, type FormEvent } from 'react';
import { useCreateAccount } from '@/hooks/use-accounts';
import { useAuthStore } from '@/stores/auth.store';
import { countries, currencies, industries } from '@/lib/profile-options';
import { Button } from '@/components/ui/button';
import { AccountFormSchema } from '@/lib/customer-input';

const control = 'mt-1 block h-10 w-full rounded-md border border-outline-variant bg-surface px-3 text-sm text-on-surface';
function Options({ items }: { items: { value: string; label: string }[] }) {
  return <>{items.map(item => <option value={item.value} key={item.value}>{item.label}</option>)}</>;
}

export default function NewAccountPage() {
  const itemName = useTerm('termAccounts', 'Accounts').replace(/s$/i, '').toLowerCase();
  const router = useRouter();
  const maySetCode = useAuthStore(s => s.roles?.includes('SUPER_ADMIN'));
  const ownerId = useAuthStore(s => s.userId);
  const canRead = useAuthStore(s=>s.hasPermission('accounts:read'));
  const [checking,setChecking]=useState(false);
  const allowed = useAuthStore(s => s.hasPermission('accounts:create'));
  const create = useCreateAccount();
  const [customFields,setFields]=useState<Record<string,unknown>>({});
  const [person, setPerson] = useState(false);
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  useExpiryDraft(() => ({ values: Object.fromEntries(new FormData(form.current!)), customFields, person }), saved => {
    setFields(saved.customFields);
    setPerson(saved.person);
    for (const [name, value] of Object.entries(saved.values)) {
      const field = form.current?.elements.namedItem(name);
      if ((field instanceof HTMLInputElement || field instanceof HTMLSelectElement) && typeof value === 'string') field.value = value;
    }
    setError('Your draft has been restored. Review it before saving.');
  });
  if (!ownerId || !allowed) return <p role="alert">You need permission to create accounts.</p>;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending || checking) return;
    const entries = Array.from(new FormData(event.currentTarget), ([key, value]) => [key, String(value).trim()]);
    const values = Object.fromEntries(entries.filter(([, value]) => value));
    const result = AccountFormSchema.safeParse({ ...values, customFields, ownerId, accountKind: person ? 'INDIVIDUAL' : 'ORGANIZATION' });
    if (!result.success) {
      const issue = result.error.issues[0];
      setError([issue?.path.join('.'), issue?.message].filter(Boolean).join(' — '));
      return;
    }
    setError('');
    try {
      setChecking(true);
      if (canRead) {
        const matches = await apiClients.accounts.post<{name:string;reason:string}[]>('/accounts/possible-matches', {
          name:result.data.name,email:result.data.email,phone:result.data.phone,country:result.data.country,
        });
        if (matches.length && !window.confirm('Possible duplicate accounts\n' +
          matches.map(row => row.name + ' · same ' + row.reason).join('\n') +
          '\nCreate a separate account anyway? Only continue for a distinct person or a shared contact.')) return;
      }
      const account = await create.mutateAsync(result.data);
      router.push('/accounts/' + account.id);
    } catch {
      setError('The account could not be saved. Check for duplicates and required fields, then try again.');
    } finally {setChecking(false)}
  }
  return <form ref={form} onSubmit={submit} className="min-h-full bg-surface text-on-surface">
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-outline-variant px-6 py-4">
      <h1 className="text-xl font-semibold">New {itemName}</h1>
      <div className="flex items-center gap-5"><Link href="/accounts">Cancel</Link>
        <Button type="submit" disabled={checking || create.isPending}>{create.isPending ? 'Saving…' : 'Save account'}</Button>
      </div>
    </header>
    <div className="mx-auto max-w-5xl space-y-6 px-6 py-6 text-sm">
      {error && <p role="alert" className="text-error">{error}</p>}
      <fieldset className="flex flex-wrap gap-5">
        <legend className="mb-2 font-semibold">Customer kind</legend>
        <label><input type="radio" checked={!person} onChange={() => setPerson(false)} /> Organization</label>
        <label><input type="radio" checked={person} onChange={() => setPerson(true)} /> Individual</label>
      </fieldset>
      <div className="grid gap-5 sm:grid-cols-2">
        <label>{person ? 'Full name' : 'Account name'} *<input name="name" required maxLength={200} className={control} /></label>
        <label>Relationship<select name="type" className={control}>
          <option value="PROSPECT">Prospect</option><option value="CUSTOMER">Customer</option>
          {!person && <><option value="PARTNER">Partner</option><option value="RESELLER">Reseller</option><option value="COMPETITOR">Competitor</option></>}
        </select></label>
        {!person && <><label>Industry<select name="industry" className={control}><option value="">Select industry</option><Options items={industries} /></select></label>
          <label>Website<input name="website" type="url" placeholder="https://" className={control} /></label></>}
        {maySetCode && <label>Account code<input name="code" maxLength={100} placeholder="Leave blank for automatic numbering if configured" className={control} /></label>}
        <label>Email<input name="email" type="email" className={control} /></label>
        <label>Phone<input name="phone" type="tel" maxLength={30} className={control} /></label>
      </div>
      <fieldset className="grid gap-5 border-t border-outline-variant pt-4 sm:grid-cols-2">
        <legend className="pr-3 font-semibold">Billing information</legend>
        <label>Currency *<select name="currency" required className={control}><option value="">Select currency</option><Options items={currencies} /></select></label>
        <label>Billing country<select name="billingCountry" className={control}><option value="">Select country</option><Options items={countries} /></select></label>
        <label>Billing address<input name="billingAddressLine1" maxLength={500} className={control} /></label>
        <label>Billing city<input name="billingCity" maxLength={120} className={control} /></label>
        {!person && <label>VAT number<input name="vatNumber" maxLength={50} className={control} /></label>}
      </fieldset>
    </div>
  <RecordFields entity="account" value={customFields} onChange={setFields}/></form>;
}
