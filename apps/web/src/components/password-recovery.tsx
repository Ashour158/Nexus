'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { NexusMark } from '@/components/ui/nexus-mark';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function PasswordRecovery({ mode }: { mode: 'forgot' | 'reset' }) {
  const reset = mode === 'reset';
  const token = useRef('');
  const [ready, setReady] = useState(!reset);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!reset || token.current) return;
    const value = new URLSearchParams(window.location.search).get('token');
    window.history.replaceState(window.history.state, '', '/reset-password');
    if (!value || value.length < 16) {
      setError('This reset link is incomplete. Request a new one.');
      return;
    }
    token.current = value;
    setReady(true);
  }, [reset]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || done || busy) return;
    const fields = new FormData(event.currentTarget);
    const newPassword = fields.get('password');
    if (reset && newPassword !== fields.get('confirm')) {
      setError('Passwords do not match.');
      return;
    }
    const body = reset
      ? { token: token.current, newPassword }
      : { email: String(fields.get('email')).trim(), workspaceSlug: String(fields.get('slug')).trim() || undefined };
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/bff/auth/auth/' + mode + '-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error',
      });
      if (response.status === 429) { setError('Too many attempts. Wait a minute and try again.'); return; }
      if (!response.ok || !(await response.json()).success) {
        setError(reset ? 'Check the password requirements. If the link expired or was used, request a new one.'
          : 'Could not request a reset. Check your address and try again or contact your administrator.');
        return;
      }
      token.current = '';
      setDone(true);
    } catch {
      setError('Could not confirm your request. Check your connection before trying again.');
    } finally { setBusy(false); }
  }

  return <main className="access-page">
    <form className="access-form space-y-4" onSubmit={submit}>
      <div className="public-brand"><NexusMark /> nexus</div>
      <h1 className="text-2xl font-semibold">{reset ? 'Choose a new password' : 'Forgot password?'}</h1>
      {done ? <p role="status">{reset ? 'Password changed. Sign in again with your new password.'
        : 'If your account is eligible, check your inbox for a link valid for one hour. Contact your administrator if it does not arrive.'}</p>
        : ready && <>
          {reset ? <>
            <p>Use 12–128 characters with uppercase and lowercase letters, a number and a special character.</p>
            <label className="block">New password<Input required name="password" type="password" minLength={12} maxLength={128} autoComplete="new-password" /></label>
            <label className="block">Confirm new password<Input required name="confirm" type="password" minLength={12} maxLength={128} autoComplete="new-password" /></label>
          </> : <>
            <label className="block">Work email<Input required name="email" type="email" autoComplete="email" /></label>
            <label className="block">Workspace slug<Input name="slug" maxLength={60} aria-describedby="workspace-help" /></label>
            <p className="text-sm" id="workspace-help">Required if you use this email in multiple workspaces. Ask your administrator for the workspace slug.</p>
          </>}
          <Button type="submit" isLoading={busy} disabled={busy}>{reset ? 'Save new password' : 'Request reset link'}</Button>
        </>}
      {error && <p role="alert">{error}</p>}
      {error && reset && <Link className="block underline" href="/forgot-password">Request a new link</Link>}
      <Link className="block underline" href="/login">Back to sign in</Link>
    </form>
  </main>;
}
