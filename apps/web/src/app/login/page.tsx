'use client';

import Link from 'next/link';
import { NexusMark } from '@/components/ui/nexus-mark';
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import axios from 'axios';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useAuthStore } from '@/stores/auth.store';
import { resumeExpiredForm } from '@/hooks/use-expiry-draft';
import { establishSession } from '@/lib/auth-session';
import { useI18n, useT } from '@/i18n/provider';

interface Workspace {
  tenantId: string;
  slug: string;
  name: string;
}

/**
 * Minimal email/password login that exchanges credentials with `auth-service`
 * (POST /auth/login). Keycloak SSO will layer on top in a later prompt.
 *
 * Multi-workspace: on submit we first look up which workspaces the email has an
 * account in (GET /auth/workspaces). 0–1 workspaces log in straight through
 * (the single slug, if any); >1 reveals an inline picker and asks the user to
 * choose before the login POST goes out with the selected `workspaceSlug`.
 */
function returnPath(value: string | null) {
  return value && /^\/(?![\/\\])/.test(value) && !/[\u0000-\u001f]/.test(value) ? value : null;
}

export default function LoginPage() {
  const t = useT();
  const { locale } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  const setSession = useAuthStore((s) => s.setSession);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selectedSlug, setSelectedSlug] = useState('');

  useEffect(() => {
    if (
      process.env.NODE_ENV !== 'development' ||
      process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS === 'false'
    ) {
      return;
    }

    setSession({
      accessToken: 'dev-preview-token',
      userId: 'dev.admin@nexus.local',
      tenantId: 'default',
      roles: ['admin'],
      permissions: ['*'],
    });
    document.cookie = 'nexus_session=dev-preview;path=/;max-age=86400;SameSite=Lax';
    router.replace(returnPath(searchParams.get('redirect')) ?? '/');
  }, [router, searchParams, setSession]);

  const [resetToken, setResetToken] = useState('');
  const authUrl = '/api/auth/public';

  /** POST /auth/login (optionally scoped to a workspace) and run the shared
   * post-auth sequence. Returns nothing; throws are handled by the caller. */
  const doLogin = async (workspaceSlug?: string) => {
    const res = await axios.post<{
      success: boolean;
      data: { accessToken: string; refreshToken?: string; mustChangePassword?: boolean };
    }>(`${authUrl}/auth/login`, {
      email,
      password,
      ...(workspaceSlug ? { workspaceSlug } : {}),
    });

    if (!res.data?.success || !res.data.data?.accessToken) {
      throw new Error('Authentication failed');
    }
    const { accessToken, refreshToken } = res.data.data;
    if (res.data.data.mustChangePassword) {
      setResetToken(accessToken);
      return;
    }
    await establishSession({ accessToken, refreshToken }, setSession);
    const redirect = returnPath(searchParams.get('redirect'));
    if (redirect && searchParams.get('expired') === '1') resumeExpiredForm(redirect);
    // A deliberate deep link must survive a first sign-in on this browser.
    if (redirect && redirect !== '/onboarding') {
      document.cookie = 'nexus_onboarding_seen=1;path=/;SameSite=Lax' + (location.protocol === 'https:' ? ';Secure' : '');
    }
    router.replace(redirect ?? '/deals');
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      // If the picker is already showing, the user has resolved which workspace
      // to sign into — go straight to the scoped login.
      if (workspaces.length > 1) {
        if (!selectedSlug) {
          setError('Select a workspace to continue.');
          return;
        }
        await doLogin(selectedSlug);
        return;
      }

      // Resolve which workspace(s) this email belongs to before authenticating.
      // Always 200; degrade gracefully to a plain login if the lookup fails.
      let found: Workspace[] = [];
      try {
        const wsRes = await axios.get<{
          success: boolean;
          data: { workspaces: Workspace[] };
        }>(`${authUrl}/auth/workspaces`, { params: { email } });
        found = wsRes.data?.data?.workspaces ?? [];
      } catch {
        found = [];
      }

      if (found.length > 1) {
        // Reveal the picker and ask the user to choose + resubmit.
        setWorkspaces(found);
        setSelectedSlug(found[0]?.slug ?? '');
        return;
      }

      // 0 or 1 workspace: log in as today (single slug when known).
      await doLogin(found[0]?.slug);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 429) {
        const header = String(err.response.headers['retry-after'] ?? '');
        const seconds = /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000);
        setError(Number.isFinite(seconds) && seconds > 0
          ? locale === 'ar' ? `حاول تسجيل الدخول مجددًا بعد ${seconds} ثانية.` : `Try signing in again in ${seconds} seconds.`
          : locale === 'ar' ? 'محاولات كثيرة. حاول لاحقًا.' : 'Too many attempts. Please try again later.');
        return;
      }
      const message =
        axios.isAxiosError(err) && err.response?.data?.error
          ? String(err.response.data.error)
          : err instanceof Error
            ? err.message
            : 'Unable to sign in right now';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const multiWorkspace = workspaces.length > 1;

  if (resetToken) return (
    <main className="mx-auto max-w-md p-8">
      <h1 className="text-xl font-bold">Replace your temporary password</h1>
      <form className="my-6 grid gap-4" onSubmit={async event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const newPassword = String(data.get('password'));
        if (newPassword !== data.get('confirm') || newPassword === password) {
          setError('Choose a different password and confirm it exactly.');
          return;
        }
        setSubmitting(true);
        try {
          await axios.post('/bff/auth/auth/change-password', { currentPassword: password, newPassword },
            { headers: { Authorization: 'Bearer ' + resetToken } });
          setPassword('');
          setResetToken('');
          setError('Password updated. Sign in again with your new password.');
        } catch {
          setError('Password update failed. Check your password policy or sign in again.');
        } finally { setSubmitting(false); }
      }}>
        <label>New password<input name="password" type="password" autoComplete="new-password" required minLength={12} className="input" /></label>
        <label>Confirm password<input name="confirm" type="password" autoComplete="new-password" required minLength={12} className="input" /></label>
        {error && <p role="alert">{error}</p>}
        <Button type="submit" disabled={submitting}>Change password</Button>
      </form>
    </main>
  );

  return (
    <main className="access-page">
      <form
        onSubmit={onSubmit}
        className="access-form"
      >
        <div className="public-brand"><NexusMark /> nexus</div>
        <h1 className="text-3xl font-semibold text-on-surface">{t('auth.title')}</h1>
        <p className="mt-1 text-sm text-on-surface-variant">
          {t('auth.subtitle')}
        </p>

         {searchParams.get('revocation') === 'unconfirmed' && (
          <p role="alert">We could not confirm server sign-out. Close this browser and ask your administrator to revoke the session.</p>
        )}
        {searchParams.get('expired') === '1' && <p role="status" className="mt-3 text-sm">
          Your session expired. Sign in to the same workspace to continue.
        </p>}
        <div className="mt-6 space-y-4">
          <FormField label={t('auth.email')} required>
            {({ id }) => (
              <Input
                id={id}
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  // Email changed — the resolved workspace list no longer applies.
                  if (workspaces.length > 0) {
                    setWorkspaces([]);
                    setSelectedSlug('');
                  }
                }}
                required
              />
            )}
          </FormField>
          <FormField label={t('auth.password')} required>
            {({ id }) => (
              <Input
                id={id}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            )}
          </FormField>

          <Link className="inline-block font-medium text-primary underline" href="/forgot-password">Forgot password?</Link>
          {multiWorkspace ? (
            <FormField
              label={t('auth.workspace')}
              required
              hint={t('auth.workspaceHint')}
            >
              {({ id, describedBy }) => (
                <select
                  id={id}
                  aria-describedby={describedBy}
                  value={selectedSlug}
                  onChange={(e) => setSelectedSlug(e.target.value)}
                  required
                  className="flex h-10 w-full rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-1 text-sm text-on-surface focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                >
                  <option value="" disabled>
                    {t('auth.selectWorkspace')}
                  </option>
                  {workspaces.map((ws) => (
                    <option key={ws.tenantId} value={ws.slug}>
                      {ws.name}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          ) : null}
        </div>

        {error ? (
          <p role="alert" className="mt-4 text-sm text-error">
            {error}
          </p>
        ) : null}

        <div className="mt-6 flex justify-end">
          <Button type="submit" disabled={submitting}>
            {submitting
              ? t('auth.signingIn')
              : multiWorkspace
                ? t('auth.continue')
                : t('auth.signIn')}
          </Button>
        </div>

        <p className="mt-6 text-center text-sm text-on-surface-variant">
          {t('auth.needWorkspace')}{' '}
          <a href="/register" className="font-medium text-primary underline">
            {t('auth.createAccount')}
          </a>
        </p>

        <p className="mt-4 text-center text-xs text-on-surface-variant">
          {t('auth.termsIntro')}{' '}
          <a href="/legal/terms" className="underline hover:text-on-surface-variant">{t('auth.terms')}</a>{' '}
          {t('auth.and')}{' '}
          <a href="/legal/privacy" className="underline hover:text-on-surface-variant">{t('auth.privacy')}</a>.
        </p>
      </form>
    </main>
  );
}
