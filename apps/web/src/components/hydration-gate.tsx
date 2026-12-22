'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { deriveDisplayName } from '@/lib/auth-session';
import { useAuthStore } from '@/stores/auth.store';

const identity = z.object({
  userId: z.string().min(1),
  tenantId: z.string().min(1),
  email: z.string().nullish(),
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
});

/**
 * Rehydrates the persisted auth store on the client, then renders children.
 *
 * The auth store uses `skipHydration: true`, so on the server AND the first
 * client render it is empty — identical markup, no hydration mismatch. After
 * mount we rehydrate from sessionStorage and flip to the real UI (client-only,
 * so nothing to mismatch). This makes permission-gated pages that early-return a
 * different tree based on `hasPermission()` safe (fixes React #418/#422 crashes).
 */
export function HydrationGate({ children }: { children: ReactNode }) {
  const [hydrated, setHydrated] = useState(false);

  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => controller.abort(), 10000);
    async function restore() {
      await useAuthStore.persist.rehydrate();
      if (!active) return;
      const state = useAuthStore.getState();
      // Session storage is per tab. Do not open an empty, permissionless
      // workspace just because a deep link was opened in a new tab.
      if ((!state.userId || !state.tenantId) && document.cookie.split(';').some(c => c.trim() === 'nexus_session=1')) {
        const response = await fetch('/bff/auth/me/session-context', {
          cache: 'no-store', signal: controller.signal, redirect: 'follow',
        });
        if (response.status===401 && active) {
          useAuthStore.getState().clearSession();
          window.location.replace('/login?reason=expired');
          return;
        }
        if (!response.ok) throw new Error('Session unavailable');
        const data = identity.parse((await response.json()).data);
        if (!active) return;
        useAuthStore.setState({
          userId: data.userId, tenantId: data.tenantId,
          email: data.email ?? null, displayName: deriveDisplayName(data) ?? null,
          roles: data.roles, permissions: data.permissions,
          accessToken: null, refreshToken: null,
        });
      }
      setHydrated(true);
    }
    void restore().catch(() => { if (active) setFailed(true); })
      .finally(() => window.clearTimeout(timer));
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [attempt]);

  if (failed) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4">
        <p role="alert">We couldn’t verify your session. Retry or sign in again.</p>
        <button type="button" className="btn-primary" onClick={() => {
          setFailed(false);
          setAttempt(value => value + 1);
        }}>Try again</button>
        <a href="/login" className="underline">Sign in again</a>
      </main>
    );
  }

  if (!hydrated) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-outline-variant border-t-primary" />
          <span className="text-sm text-on-surface-variant">Loading…</span>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
