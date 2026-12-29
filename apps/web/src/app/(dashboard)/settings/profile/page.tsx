'use client';

import { memberCode } from '@/lib/member-label';
import Image from 'next/image';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import {
  Briefcase,
  Link,
  Mail,
  Globe,
  Plus,
  Save,
  Shield,
  User,
  X,
} from 'lucide-react';

type Tab = 'personal' | 'professional' | 'security';

const TABS = [
  { id: 'personal' as Tab, label: 'Personal Info', icon: User },
  { id: 'professional' as Tab, label: 'Professional', icon: Briefcase },
  { id: 'security' as Tab, label: 'Account & Security', icon: Shield },
];

/**
 * The avatar is displayed, not uploaded.
 *
 * There was an upload control here that POSTed to /api/storage/upload. No such
 * route exists, and the storage service cannot take one: its upload endpoint
 * accepts only DEAL, CONTACT, ACCOUNT, LEAD and QUOTE entity types, so a proxy
 * would have nothing to attach an avatar to. Making it work needs a USER entity
 * in storage-service, which is a service change and not a route. Until then the
 * page shows the avatar the user record already carries, or initials.
 */
function AvatarDisplay({ avatarUrl }: { avatarUrl?: string | null }) {
  return (
    <div className="flex flex-col items-center gap-3">
      <div className="relative">
        <div className="h-24 w-24 overflow-hidden rounded-full border-4 border-surface bg-surface-container-highest shadow-md">
          {avatarUrl ? (
            <Image
              src={avatarUrl}
              alt="Avatar"
              width={96}
              height={96}
              unoptimized
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-primary-container text-primary">
              <User className="h-10 w-10" />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PersonalTab({ profile, user, onSave }: { profile: Record<string, unknown>; user: Record<string, unknown>; onSave: (data: Record<string, unknown>) => void }) {
  const [form, setForm] = useState({
    firstName: (user.firstName as string) || '',
    lastName: (user.lastName as string) || '',
    phone: (user.phone as string) || '',
    bio: (profile.bio as string) || '',
    dateOfBirth: (profile.dateOfBirth as string)?.split('T')[0] || '',
    nationality: (profile.nationality as string) || '',
    personalEmail: (profile.personalEmail as string) || '',
    linkedInUrl: (profile.linkedInUrl as string) || '',
    twitterHandle: (profile.twitterHandle as string) || '',
    githubHandle: (profile.githubHandle as string) || '',
    country: (profile.country as string) || '',
    city: (profile.city as string) || '',
    address: (profile.address as string) || '',
  });

  const set = (key: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <form onSubmit={(e) => { e.preventDefault(); onSave(form); }} className="space-y-6">
      <div className="grid grid-cols-2 gap-4">
        <input aria-label="First name" value={form.firstName} onChange={set('firstName')} placeholder="First Name" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
        <input aria-label="Last name" value={form.lastName} onChange={set('lastName')} placeholder="Last Name" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
      </div>
      <textarea aria-label="Bio" value={form.bio} onChange={set('bio')} rows={3} placeholder="A short bio about yourself..." className="w-full resize-none rounded-lg border border-outline-variant px-3 py-2 text-sm" />
      <div className="grid grid-cols-2 gap-4">
        <input aria-label="Phone" value={form.phone} onChange={set('phone')} placeholder="Phone" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
        <input aria-label="Personal email" type="email" value={form.personalEmail} onChange={set('personalEmail')} placeholder="Personal Email" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
        <input aria-label="Date of birth" type="date" value={form.dateOfBirth} onChange={set('dateOfBirth')} className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
        <input aria-label="Nationality" value={form.nationality} onChange={set('nationality')} placeholder="Nationality" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
      </div>
      <div className="space-y-3 border-t pt-4">
            <div className="flex items-center gap-2"><Link className="h-4 w-4 text-primary" /><input aria-label="Linked in url" value={form.linkedInUrl} onChange={set('linkedInUrl')} placeholder="https://linkedin.com/in/..." className="flex-1 rounded-lg border border-outline-variant px-3 py-2 text-sm" /></div>
        <div className="flex items-center gap-2"><Mail className="h-4 w-4 text-info" /><input aria-label="Twitter handle" value={form.twitterHandle} onChange={set('twitterHandle')} placeholder="@handle" className="flex-1 rounded-lg border border-outline-variant px-3 py-2 text-sm" /></div>
            <div className="flex items-center gap-2"><Globe className="h-4 w-4 text-on-surface" /><input aria-label="Github handle" value={form.githubHandle} onChange={set('githubHandle')} placeholder="github username" className="flex-1 rounded-lg border border-outline-variant px-3 py-2 text-sm" /></div>
      </div>
      <div className="grid grid-cols-2 gap-4 border-t pt-4">
        <input aria-label="Country" value={form.country} onChange={set('country')} placeholder="Country" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
        <input aria-label="City" value={form.city} onChange={set('city')} placeholder="City" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
      </div>
      <div className="flex justify-end">
        <button type="submit" className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary"><Save className="h-4 w-4" /> Save Personal Info</button>
      </div>
    </form>
  );
}

function ProfessionalTab({ profile, email, onSave }: { email: string; profile: Record<string, unknown>; onSave: (data: Record<string, unknown>) => void }) {
  const work = [
    ['Work email', email], ['Job title', profile.jobTitle], ['Reports to', profile.managerName],
    ['Department', profile.departmentName || profile.department], ['Job level',profile.levelName],
    ['Employee number',profile.employeeId], ['Start date',String(profile.startDate ?? '').slice(0,10)],
  ];
  const [skills, setSkills] = useState<string[]>((profile.skills as string[]) || []);
  const [skillInput, setSkillInput] = useState('');
  const [certs, setCerts] = useState<Array<{ name: string; issuer: string; year: string }>>((profile.certifications as Array<{ name: string; issuer: string; year: string }>) || []);

  function addSkill() {
    if (skillInput.trim() && !skills.includes(skillInput.trim())) {
      setSkills((s) => [...s, skillInput.trim()]);
      setSkillInput('');
    }
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); onSave({ skills, certifications: certs }); }} className="space-y-6">
      <section aria-label="Employment information">
        <h2 className="font-semibold">Work and reporting line</h2>
        <p className="mt-1 text-sm text-on-surface-variant">Your workspace administrator manages these details.</p>
        <dl className="mt-4 grid gap-4 sm:grid-cols-2">
          {work.map(([label,value]) => <div key={String(label)}>
            <dt className="text-xs text-on-surface-variant">{String(label)}</dt>
            <dd className="break-words font-medium">{value ? String(value) : 'Not assigned'}</dd>
          </div>)}
        </dl>
      </section>
      <div className="border-t pt-4">
        <div className="mb-2 flex flex-wrap gap-2">{skills.map((skill) => <span key={skill} className="flex items-center gap-1 rounded-full bg-primary-container px-2 py-1 text-xs text-primary">{skill}<button type="button" onClick={() => setSkills((s) => s.filter((x) => x !== skill))}><X className="h-3 w-3" /></button></span>)}</div>
        <div className="flex gap-2">
          <input value={skillInput} onChange={(e) => setSkillInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addSkill())} placeholder="Add a skill" className="flex-1 rounded-lg border border-outline-variant px-3 py-2 text-sm" />
          <button type="button" onClick={addSkill} className="rounded-lg bg-surface-container-high px-3 py-2"><Plus className="h-4 w-4" /></button>
        </div>
      </div>
      <div className="space-y-2 border-t pt-4">
        {certs.map((cert, i) => (
          <div key={`${cert.name}-${i}`} className="grid grid-cols-[1fr_1fr_80px_24px] gap-2">
            <input value={cert.name} onChange={(e) => setCerts((all) => all.map((c, idx) => idx === i ? { ...c, name: e.target.value } : c))} placeholder="Certification" className="rounded-lg border border-outline-variant px-3 py-2 text-sm" />
            <input value={cert.issuer} onChange={(e) => setCerts((all) => all.map((c, idx) => idx === i ? { ...c, issuer: e.target.value } : c))} placeholder="Issuer" className="rounded-lg border border-outline-variant px-3 py-2 text-sm" />
            <input value={cert.year} onChange={(e) => setCerts((all) => all.map((c, idx) => idx === i ? { ...c, year: e.target.value } : c))} placeholder="Year" className="rounded-lg border border-outline-variant px-3 py-2 text-sm" />
            <button type="button" onClick={() => setCerts((all) => all.filter((_, idx) => idx !== i))}><X className="h-4 w-4 text-on-surface-variant" /></button>
          </div>
        ))}
        <button type="button" onClick={() => setCerts((all) => [...all, { name: '', issuer: '', year: '' }])} className="text-sm text-primary">Add Certification</button>
      </div>
      <div className="flex justify-end"><button type="submit" className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary"><Save className="h-4 w-4" /> Save Professional Info</button></div>
    </form>
  );
}

/**
 * Self-service password change.
 *
 * This used to be an anchor pointing at /api/auth/change-password, which no route
 * served: clicking it 404'd. auth-service does have POST /api/v1/auth/change-password
 * (it is the second half of the invite flow, where a temp password must be
 * changed on first login), so the affordance is real and only the route and the
 * form were missing. The label no longer claims SSO: passwords are local.
 */
function ChangePasswordForm() {
  const token = useAuthStore((s) => s.accessToken);
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [confirmPassword, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!currentPassword || !newPassword) return;
    if (newPassword !== confirmPassword) {
      notify.error('The new passwords do not match');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { ...(token?{ Authorization: `Bearer ${token}` }:{}), 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: { message?: string } };
      if (res.ok && json.success !== false) {
        notify.success('Password changed');
        setCurrent('');
        setNew('');
        setConfirm('');
      } else {
        notify.error(json.error?.message ?? 'Could not change the password');
      }
    } catch {
      notify.error('Could not change the password');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <input
        type="password"
        value={currentPassword}
        onChange={(e) => setCurrent(e.target.value)}
        placeholder="Current password"
        autoComplete="current-password"
        className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm"
      />
      <input
        type="password"
        value={newPassword}
        onChange={(e) => setNew(e.target.value)}
        placeholder="New password"
        autoComplete="new-password"
        className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm"
      />
      <input
        type="password"
        value={confirmPassword}
        onChange={(e) => setConfirm(e.target.value)}
        placeholder="Confirm new password"
        autoComplete="new-password"
        className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm"
      />
      <button
        type="submit"
        disabled={busy || !currentPassword || !newPassword}
        className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary disabled:opacity-60"
      >
        {busy ? 'Changing…' : 'Change password'}
      </button>
    </form>
  );
}

function SecurityTab({ user }: { user: Record<string, unknown> }) {
  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-outline-variant bg-surface-container-low p-4">
        <h3 className="mb-2 text-sm font-semibold text-on-surface">Login Email</h3>
        <p className="text-sm text-on-surface-variant">{user.email as string}</p>
      </div>
      <div className="rounded-xl border border-outline-variant bg-surface-container-low p-4">
        <h3 className="mb-2 text-sm font-semibold text-on-surface">Password</h3>
        <ChangePasswordForm />
      </div>
      <div className="rounded-xl border border-outline-variant bg-surface-container-low p-4">
        <p className="text-xs text-on-surface-variant">Last login: {user.lastLoginAt ? new Date(user.lastLoginAt as string).toLocaleString() : 'Never'}</p>
      </div>
    </div>
  );
}

export default function ProfileSettingsPage() {
  const [activeTab, setActiveTab] = useState<Tab>('personal');
  const token = useAuthStore((s) => s.accessToken);
  const memberId = useAuthStore(s => s.userId);
  const qc = useQueryClient();

  const tenant = useAuthStore(s=>s.tenantId);
  const { data, isLoading, isError, refetch } = useQuery({
    enabled:!!tenant && !!memberId,
    queryKey: ['profile', 'me',tenant,memberId],
    queryFn: () => fetch('/api/auth/profile/me', { headers: token ? { Authorization: `Bearer ${token}` } : {} }).then((r) => r.json()),
  });

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      fetch('/api/auth/profile/me', {
        method: 'PUT',
        headers: { ...(token?{ Authorization: `Bearer ${token}` }:{}), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json()),
    onSuccess: (res) => {
      if (res.success) {
        notify.success('Profile saved');
        qc.invalidateQueries({ queryKey: ['profile', 'me'] });
      } else notify.error('Save failed', res.error?.message || 'Check your profile fields and try again.');
    },
    onError: () => notify.error('Save failed'),
  });

  if (isLoading) return <div className="flex h-64 items-center justify-center"><div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" /></div>;

  if(isError || !data?.data) return <div role="alert">Unable to load your profile. <button type="button" className="underline" onClick={()=>refetch()}>Retry</button></div>;
  const user = data.data;
  const profile = user.profile || {};

  const panels: Record<Tab, React.ReactNode> = {
    personal: <PersonalTab profile={profile} user={user} onSave={save.mutate} />,
    professional: <ProfessionalTab email={user.email} profile={profile} onSave={save.mutate} />,
    security: <SecurityTab user={user} />,
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <h1 className="text-2xl font-semibold text-on-surface">My Profile</h1>
      <div className="mt-6 overflow-hidden rounded-2xl border border-outline-variant bg-surface shadow-sm">
        <div className="flex items-center gap-6 bg-gradient-to-r from-primary to-primary px-8 py-6">
          <AvatarDisplay avatarUrl={user.avatarUrl as string | undefined} />
          <div className="text-white">
            <h2 className="text-xl font-bold">{user.firstName as string} {user.lastName as string}</h2>
            <p className="mt-1 text-xs">{user.email as string}</p>
            {memberId && <p className="mt-1 text-xs">Team member code · {memberCode(memberId)}</p>}
          </div>
        </div>
        <div className="flex border-b border-outline-variant bg-surface-container-low">
          {TABS.map((tab) => {
            const Icon = tab.icon;
            return (
              <button key={tab.id} onClick={() => setActiveTab(tab.id)} className={`flex items-center gap-2 border-b-2 px-6 py-3 text-sm font-medium ${activeTab === tab.id ? 'border-primary bg-surface text-primary' : 'border-transparent text-on-surface-variant'}`}>
                <Icon className="h-4 w-4" />
                {tab.label}
              </button>
            );
          })}
        </div>
        <div className="p-8">{panels[activeTab]}</div>
      </div>
    </div>
  );
}
