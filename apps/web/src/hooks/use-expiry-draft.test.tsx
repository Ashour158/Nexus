import { afterEach, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useAuthStore } from '@/stores/auth.store';
import { useExpiryDraft, resumeExpiredForm } from './use-expiry-draft';

vi.unmock('@/stores/auth.store');

afterEach(() => { sessionStorage.clear(); });

it('restores only on expiration and only for the same user and workspace', () => {
  const restore = vi.fn();
  const mount = () => renderHook(() => useExpiryDraft(() => ({ name: 'Draft' }), restore));
  useAuthStore.setState({userId:'rep', tenantId:'a'});
  const first = mount();
  expect(sessionStorage.getItem('nexus:interrupted-form')).toBeNull();
  window.dispatchEvent(new Event('nexus:session-expired'));
  first.unmount();
  document.cookie = 'nexus_onboarding_seen=; path=/; max-age=0';
  resumeExpiredForm(window.location.pathname);
  expect(document.cookie).toContain('nexus_onboarding_seen=1');
  const second = mount();
  expect(restore).toHaveBeenCalledWith({name:'Draft'});
  expect(sessionStorage.getItem('nexus:interrupted-form')).toBeNull();
  window.dispatchEvent(new Event('nexus:session-expired'));
  second.unmount();
  useAuthStore.setState({userId:'rep', tenantId:'b'});
  document.cookie = 'nexus_onboarding_seen=; path=/; max-age=0';
  resumeExpiredForm(window.location.pathname);
  expect(document.cookie).not.toContain('nexus_onboarding_seen=');
  mount().unmount();
  expect(restore).toHaveBeenCalledTimes(1);
});
