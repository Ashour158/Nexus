'use client';

import { useEffect, useRef } from 'react';
import { useAuthStore } from '@/stores/auth.store';

const key = 'nexus:interrupted-form';

// If the browser cleared *all* cookies during expiry, the onboarding
// middleware would redirect a returning user away from their interrupted form.
// Restore only the 'seen' hint, only after re-authentication as that same user.
export function resumeExpiredForm(redirect: string) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const { userId, tenantId } = useAuthStore.getState();
    if (userId && tenantId && saved.user === userId && saved.tenant === tenantId &&
        saved.expires > Date.now() && saved.path === new URL(redirect,window.location.origin).pathname) {
      document.cookie = 'nexus_onboarding_seen=1; path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
    } else {
      sessionStorage.removeItem(key);
    }
  } catch { /* Unavailable storage should not interfere with login. */ }
}

// Keep the draft only on confirmed expiration, scoped to this tab and identity.
// Normal typing, successful saves and explicit sign-outs do not persist a copy.
export function useExpiryDraft<T>(capture: () => T, restore: (value: T) => void) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const callbacks = useRef({capture, restore});
  callbacks.current = {capture, restore};
  useEffect(() => {
    if (!tenant || !user) return;
    const path = window.location.pathname;
    const save = () => {
      try {
        sessionStorage.setItem(key, JSON.stringify({tenant, user, path, expires: Date.now() + 900_000,
          data: callbacks.current.capture()}));
      } catch { /* Private browsing or a full session store must not prevent login. */ }
    };
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) {
        sessionStorage.removeItem(key);
        const saved = JSON.parse(raw);
        if (saved.user === user && saved.tenant === tenant && saved.path === path && saved.expires > Date.now()) {
          callbacks.current.restore(saved.data);
        }
      }
    } catch { /* Ignore invalid or unavailable storage. */ }
    window.addEventListener('nexus:session-expired', save);
    return () => window.removeEventListener('nexus:session-expired', save);
  }, [user, tenant]);
}
