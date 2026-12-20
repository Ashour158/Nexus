import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth.store';
import { HydrationGate } from './hydration-gate';

vi.unmock('@/stores/auth.store');

beforeEach(() => {
  useAuthStore.getState().clearSession();
  sessionStorage.clear();
  document.cookie = 'nexus_session=1; path=/';
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = 'nexus_session=; path=/; max-age=0';
  useAuthStore.getState().clearSession();
  sessionStorage.clear();
});

it('recovers the signed-in identity in a new tab without storing credentials', async () => {
  const fetchContext = vi.fn().mockResolvedValue(Response.json({ data: {
    userId: 'rep', tenantId: 'one', roles: ['rep'], permissions: ['tasks:read'],
    firstName: 'Jo', lastName: 'Lee', accessToken: 'not-a-session',
  } }));
  vi.stubGlobal('fetch', fetchContext);
  render(<HydrationGate>Workspace</HydrationGate>);
  expect(await screen.findByText('Workspace')).toBeInTheDocument();
  expect(fetchContext).toHaveBeenCalledWith('/bff/auth/me/session-context', expect.objectContaining({ cache: 'no-store' }));
  expect(useAuthStore.getState()).toMatchObject({
    userId: 'rep', tenantId: 'one', displayName: 'Jo Lee', permissions: ['tasks:read'],
    accessToken: null, refreshToken: null,
  });
  expect(sessionStorage.getItem('nexus-auth')).not.toContain('not-a-session');
});

it('keeps the workspace closed on denied or incomplete identity and lets a rep retry', async () => {
  const fetchContext = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ data: { roles: ['admin'] } }))
    .mockResolvedValueOnce(Response.json({ data: { userId: 'rep', tenantId: 'one', roles: [], permissions: [] } }));
  vi.stubGlobal('fetch', fetchContext);
  render(<HydrationGate>Workspace</HydrationGate>);
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.queryByText('Workspace')).toBeNull();
    expect(useAuthStore.getState().isAdmin()).toBe(false);
    fireEvent.click(retry);
  }
  expect(await screen.findByText('Workspace')).toBeInTheDocument();
});
