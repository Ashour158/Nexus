'use client';

import { passwordHint, registrationError } from './feedback';
import { industries, countries } from '@/lib/profile-options';
import { NexusMark } from '@/components/ui/nexus-mark';
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import axios from 'axios';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useAuthStore } from '@/stores/auth.store';
import { establishSession } from '@/lib/auth-session';

/**
 * Public self-registration (trial finding #2). Creates a brand-new workspace
 * (tenant) with the submitting user as its SUPER_ADMIN and signs them straight
 * in — POST /auth/register returns the same token shape as /auth/login, so we
 * reuse the exact shared post-auth sequence and land the new admin in the
 * first-run onboarding wizard.
 */
export default function RegisterPage() {
  const router = useRouter();
  const setSession = useAuthStore((s) => s.setSession);
  const [org,organization]=useState({kind:'company',legalName:'',industry:'',country:'',timezone:'UTC'});
  const [companyName, setCompanyName] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending || submitting) return;
    setError(null);
    setFieldError(null);

    if (password !== confirmPassword) {
      setFieldError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const authUrl = '/api/auth/public';
      const res = await axios.post<{
        success: boolean;
        data: { accessToken: string; refreshToken?: string };
        error?: unknown;
      }>(`${authUrl}/auth/register`, {
        companyName,
        organization:{kind:org.kind,legalName:org.legalName.trim()||undefined,
          industry:org.industry||undefined,country:org.country||undefined,timezone:org.timezone},
        email,
        password,
        firstName,
        lastName,
      });

      if (!res.data?.success || !res.data.data?.accessToken) {
        throw new Error(registrationError(res.data?.error));
      }
      const { accessToken, refreshToken } = res.data.data;
      // Same post-auth sequence as /login — see @/lib/auth-session.
      await establishSession({ accessToken, refreshToken }, setSession);
      // Land the new SUPER_ADMIN in the first-run wizard.
      router.push('/onboarding');
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.error?.code === 'WORKSPACE_PENDING') {
        setPending(true);
        setPassword('');
        setConfirmPassword('');
      }
      const message =
        axios.isAxiosError(err) && err.response?.data?.error
          ? registrationError(err.response.data.error)
          : err instanceof Error
            ? err.message
            : 'Unable to create your workspace right now';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="access-page">
      <form
        onSubmit={onSubmit}
        className="access-form"
      >
        <div className="public-brand"><NexusMark /> nexus</div>
        <h1 className="text-3xl font-semibold text-on-surface">Create your workspace</h1>
        <p className="mt-1 text-sm text-on-surface-variant">
          Set up a new Nexus workspace and become its administrator.
        </p>

        <div className="mt-6 space-y-4">
          <FormField label="Company / Workspace name" required>
            {({ id }) => (
              <Input
                id={id}
                type="text"
                autoComplete="organization"
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                required
              />
            )}
          </FormField>
          <label className="block text-sm font-medium">Workspace type
            <select className="mt-1 w-full rounded-md border bg-surface p-2" value={org.kind} onChange={e=>organization({...org,kind:e.target.value})}>
              <option value="company">Independent company</option>
              <option value="business_line">Separate business line</option>
            </select>
          </label>
          <p className="text-xs text-on-surface-variant">Every workspace has separate users, permissions and records. A parent name does not share data.</p>
          <details open={org.kind==='business_line'}>
            <summary className="cursor-pointer font-medium">Company details and time zone</summary>
            <label className="mt-3 block text-sm">{org.kind==='business_line'?'Parent legal company name':'Registered company name'}
              <Input maxLength={120} minLength={2} required={org.kind==='business_line'} value={org.legalName} onChange={e=>organization({...org,legalName:e.target.value})}/>
            </label>
            {([['country','Country',countries],['industry','Industry',industries],['timezone','Time zone',
              [...new Set(['UTC',...Intl.supportedValuesOf('timeZone')])].map(value=>({value,label:value}))]] as const)
              .map(([key,label,choices])=><label key={key} className="mt-3 block text-sm">{label}
              <select className="mt-1 block w-full rounded border bg-surface p-2" value={org[key]} onChange={e=>organization({...org,[key]:e.target.value})}>
                {key!=='timezone' && <option value="">Choose later</option>}
                {choices.map(({value,label})=><option value={value} key={value}>{label}</option>)}
              </select></label>)}
          </details>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label="First name" required>
              {({ id }) => (
                <Input
                  id={id}
                  type="text"
                  autoComplete="given-name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  required
                />
              )}
            </FormField>
            <FormField label="Last name" required>
              {({ id }) => (
                <Input
                  id={id}
                  type="text"
                  autoComplete="family-name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  required
                />
              )}
            </FormField>
          </div>
          <FormField label="Work email" required>
            {({ id }) => (
              <Input
                id={id}
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            )}
          </FormField>
          <FormField label="Password" required hint={passwordHint}>
            {({ id, describedBy }) => (
              <Input
                id={id}
                type="password"
                autoComplete="new-password"
                aria-describedby={describedBy}
                minLength={12}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            )}
          </FormField>
          <FormField
            label="Confirm password"
            required
            error={fieldError ?? undefined}
          >
            {({ id, describedBy }) => (
              <Input
                id={id}
                type="password"
                autoComplete="new-password"
                aria-describedby={describedBy}
                invalid={Boolean(fieldError)}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            )}
          </FormField>
        </div>

        {error ? (
          <p role="alert" className="mt-4 text-sm text-error">
            {error}
          </p>
        ) : null}

        <p className="mt-5 text-sm text-on-surface-variant">
          Before creating a workspace, read the <a className="underline" href="/legal/terms" target="_blank" rel="noopener noreferrer">terms of service</a>
          {' '}and <a className="underline" href="/legal/privacy" target="_blank" rel="noopener noreferrer">privacy notice</a>.
        </p>
        <div className="mt-6 flex justify-end">
          {pending ? <a className="font-medium text-primary underline" href="/login">Sign in to resume setup</a> :
          <Button type="submit" disabled={submitting}>
            {submitting ? 'Creating workspace…' : 'Create workspace'}
          </Button>}
        </div>

        <p className="mt-6 text-center text-sm text-on-surface-variant">
          Already have an account?{' '}
          <a href="/login" className="font-medium text-primary underline">
            Sign in
          </a>
        </p>
      </form>
    </main>
  );
}
