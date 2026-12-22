'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { establishSession } from '@/lib/auth-session';
import { useAuthStore } from '@/stores/auth.store';

interface Invite {
  organisationName: string;
  email: string;
  firstName?: string;
  lastName?: string;
  status: string;
  alreadyMember: boolean;
}

export default function AcceptInvitation() {
  const [invite, setInvite] = useState<Invite>();
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const setSession = useAuthStore(s => s.setSession);
  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get('token');
    if (!value || value.length < 16) { setError('This invitation is incomplete. Request a new link.'); return; }
    const controller = new AbortController();
    void fetch('/bff/auth/auth/invite/' + encodeURIComponent(value), {
      cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (data.status !== 'PENDING' || data.alreadyMember) throw Error();
      setToken(value);
      setInvite(data);
      window.history.replaceState(window.history.state, '', '/accept-invitation');
    }).catch(() => {
      if (!controller.signal.aborted) setError('Unable to open this invitation. It may have expired or already been used.');
    });
    return () => controller.abort();
  }, []);

  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !token) return;
    const fields = new FormData(event.currentTarget);
    if (fields.get('password') !== fields.get('confirm')) { setError('Passwords do not match.'); return; }
    setBusy(true);
    setError('');
    try {
      const result = await fetch('/bff/auth/auth/invite/accept', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, referrerPolicy:'no-referrer',
        body: JSON.stringify({ token, firstName: fields.get('firstName'), lastName: fields.get('lastName'), password: fields.get('password') }),
      });
      const { data } = await result.json();
      if (!result.ok) throw Error();
      if (data.mfaRequired || !data.accessToken) { window.location.replace('/login'); return; }
      await establishSession(data, setSession);
      document.cookie = 'nexus_onboarding_seen=1; path=/; SameSite=Lax';
      window.location.replace('/dashboard');
    } catch {
      setError('Could not accept the invitation. Check the password policy or sign in if you already joined.');
      setBusy(false);
    }
  }

  return <main className="mx-auto max-w-md p-8">
    <h1 className="text-2xl font-semibold">{invite ? 'Join ' + invite.organisationName : 'Workspace invitation'}</h1>
    {!invite && !error && <p role="status">Checking your invitation…</p>}
    {error && <p role="alert" className="my-4 text-error">{error}</p>}
    {invite && <form className="my-6 grid gap-4" onSubmit={accept}>
      <p>{invite.email}</p>
      <label>First name<input required className="input" name="firstName" autoComplete="given-name" defaultValue={invite.firstName ?? ''} /></label>
      <label>Last name<input required className="input" name="lastName" autoComplete="family-name" defaultValue={invite.lastName ?? ''} /></label>
      <label>New password (12 or more characters)<input required className="input" name="password" type="password" autoComplete="new-password" minLength={12} /></label>
      <label>Confirm password<input required className="input" name="confirm" type="password" autoComplete="new-password" minLength={12}/></label>
      <button disabled={busy} className="rounded bg-primary px-4 py-3 text-on-primary" type="submit">Join workspace</button>
    </form>}
    <a className="text-primary underline" href="/login">Sign in instead</a>
  </main>;
}
