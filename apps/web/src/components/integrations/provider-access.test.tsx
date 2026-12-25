import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProviderAccess } from './provider-access';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { integration: { get } } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s:unknown) => unknown) => select({
    tenantId:'test', userId:'admin', hasPermission:()=>true,
  }),
}));

afterEach(() => { cleanup(); get.mockReset(); });

it.each([
  [true, 'Connected tools'],
  [false, 'External providers are disabled'],
  [null, 'Could not check connection availability'],
] as const)('mounts provider operations only when explicitly enabled (%s)', async (enabled, text) => {
  get.mockResolvedValue({ externalProvidersEnabled:enabled });
  const tools = vi.fn();
  function Operations() { tools(); return <p>Connected tools</p>; }
  render(<QueryClientProvider client={new QueryClient()}>
    <ProviderAccess title="Integrations"><Operations /></ProviderAccess>
  </QueryClientProvider>);
  expect(await screen.findByText(new RegExp(text), {}, {timeout:10000})).toBeVisible();
  expect(get).toHaveBeenCalledWith('/integrations/availability');
  expect(tools.mock.calls.length > 0).toBe(enabled === true);
}, 15000);
