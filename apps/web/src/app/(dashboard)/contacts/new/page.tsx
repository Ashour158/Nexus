'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import type { Account } from '@nexus/shared-types';
import { ContactFormSchema } from '@/lib/customer-input';
import { CustomerAccountPicker, type CustomerKind } from '@/components/crm/CustomerAccountPicker';
import { DuplicateWarning } from '@/components/crm/DuplicateWarning';
import { RecordFields } from '@/components/crm/record-fields';
import { useCreateContact } from '@/hooks/use-contacts';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';
import { memberLabel } from '@/lib/member-label';
import { countries } from '@/lib/profile-options';

const input = 'mt-1 block w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface';
const grid = 'grid gap-4 border-t border-outline-variant py-5 text-sm md:grid-cols-2 xl:grid-cols-3';

export default function NewContactPage() {
  const allowed = useAuthStore(s=>s.hasPermission('contacts:create'));
  const owner = useAuthStore(s=>s.userId);
  const tenant = useAuthStore(s=>s.tenantId);
  if (!allowed || !owner || !tenant) return <p role="alert">Contact creation is unavailable for this account.</p>;
  return <ContactForm key={JSON.stringify([tenant, owner])} owner={owner}/>;
}

function ContactForm({owner}:{owner:string}) {
  const router = useRouter();
  const create = useCreateContact();
  const users = useUsers({isActive:true, forContact:true, limit:200});
  const [kind,setKind] = useState<CustomerKind>('ORGANIZATION');
  const [account,setAccount] = useState<Account|null>(null);
  const [customFields,setCustomFields] = useState<Record<string,unknown>>({});
  const [first,setFirst] = useState('');
  const [last,setLast] = useState('');
  const [email,setEmail] = useState('');
  const [phone,setPhone] = useState('');
  const [mobile,setMobile] = useState('');
  const [country,setCountry] = useState('');
  const canCheck = useAuthStore(s=>s.hasPermission('contacts:read'));
  const [error,setError] = useState('');
  const locked = useRef(false);
  async function save(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (locked.current) return;
    if (!account) { setError('Select or create a customer account first.');return; }
    const form = new FormData(e.currentTarget);
    const values = Object.fromEntries(Array.from(form, ([key,value])=>[key,String(value).trim()]).filter(([,value])=>value));
    const data = ContactFormSchema.safeParse({...values,accountId:account.id,customFields,
      tags:String(form.get('tags') ?? '').split(',').map(v=>v.trim()).filter(Boolean),
      gdprConsent:form.has('gdprConsent'),doNotEmail:form.has('doNotEmail'),doNotCall:form.has('doNotCall')});
    if (!data.success) {
      const issue=data.error.issues[0];
      setError([issue?.path.join(' '),issue?.message].join(' — '));
      return;
    }
    locked.current=true;
    setError('');
    try {
      const saved = await create.mutateAsync(data.data);
      router.push('/contacts/'+encodeURIComponent(saved.id));
    } catch {
      setError('Contact could not be saved. Check for an existing contact, required fields and account access.');
      locked.current=false;
    }
  }
  return <form onSubmit={save} className="min-h-full bg-surface px-6 py-5 text-on-surface">
    <header className="mb-5 flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-xl font-semibold">New contact</h1>
      <div className="flex items-center gap-4 text-sm"><Link href="/contacts">Cancel</Link>
        <button type="submit" disabled={!account || create.isPending} className="rounded-md bg-primary px-4 py-2 font-semibold text-on-primary disabled:opacity-50">Save contact</button></div>
    </header>
    {error && <p role="alert" className="mb-4 text-sm text-error">{error}</p>}
    <div className={grid}>
      <label>Customer type<select className={input} value={kind} onChange={e=>{setKind(e.target.value as CustomerKind);setAccount(null);setCountry('');setError('');}}>
        <option value="ORGANIZATION">Business (B2B)</option><option value="INDIVIDUAL">Individual (B2C)</option></select></label>
      <label>First name *<input className={input} name="firstName" required autoComplete="given-name" value={first} onChange={e=>setFirst(e.target.value)} /></label>
      <label>Last name *<input className={input} name="lastName" required autoComplete="family-name" value={last} onChange={e=>setLast(e.target.value)} /></label>
      <div className="md:col-span-2">
        <CustomerAccountPicker kind={kind} selected={account?.name ?? ''} suggestedName={kind==='INDIVIDUAL' ? (first+' '+last).trim() : undefined} onPick={record=>{setAccount(record);setCountry(record?.country ?? '');}}/>
        {account && <p className="mt-2 text-on-surface-variant">{[account.industry,account.website,account.city,account.country].filter(Boolean).join(' · ')}</p>}
      </div>
      <label>Owner<select className={input} name="ownerId" defaultValue={owner}>
        <option value={owner}>Me</option>
        {users.data?.data.filter(u=>u.id!==owner && u.isActive).map(u=><option key={u.id} value={u.id}>{memberLabel(u)}</option>)}
      </select></label>
    </div>
    <h2 className="mb-3 font-semibold">Contact information</h2>
    <div className={grid}>
      <label>Email<input type="email" name="email" value={email} onChange={e=>setEmail(e.target.value)} autoComplete="email" className={input}/></label>
      <label>Phone<input type="tel" name="phone" value={phone} onChange={e=>setPhone(e.target.value)} className={input}/></label>
      <label>Mobile<input type="tel" name="mobile" value={mobile} onChange={e=>setMobile(e.target.value)} className={input}/></label>
      {kind==='ORGANIZATION' && <><label>Job title<input name="jobTitle" className={input}/></label>
      <label>Department<input name="department" className={input}/></label></>}
      <label>LinkedIn<input type="url" name="linkedInUrl" className={input}/></label>
      <label>Tags, separated by commas<input name="tags" className={input}/></label>
    </div>
    {canCheck && <DuplicateWarning type="contact" firstName={first} lastName={last}
      email={email} phone={phone.trim() || mobile} country={country}/>}
    <h2 className="mb-3 font-semibold">Address and communication preferences</h2>
    <div className={grid} key={account?.id ?? 'none'}>
      <label>Country<select className={input} name="country" value={country} onChange={e=>setCountry(e.target.value)}>
        <option value="">Select country</option>
        {account?.country && !countries.some(item=>item.value===account.country) && <option>{account.country}</option>}
        {countries.map(item=><option value={item.value} key={item.value}>{item.label}</option>)}
      </select></label>
      <label>City<input name="city" className={input} defaultValue={account?.city ?? ''}/></label>
      <label>Address<input name="address" className={input} defaultValue={account?.address ?? ''}/></label>
    </div>
    <div className={grid}>
      <label>Time zone<input name="timezone" className={input} placeholder="Africa/Cairo"/></label>
      <label>Preferred channel<select name="preferredChannel" className={input}><option value="">No preference</option><option value="email">Email</option><option value="phone">Phone</option><option value="whatsapp">WhatsApp</option></select></label>
      <label><input name="gdprConsent" type="checkbox"/> Consent confirmed</label>
      <label><input name="doNotEmail" type="checkbox"/> Do not email</label>
      <label><input name="doNotCall" type="checkbox"/> Do not call</label>
    </div>
    <RecordFields entity="contact" value={customFields} onChange={setCustomFields}/>
  </form>;
}
