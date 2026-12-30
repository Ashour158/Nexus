import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Page from './page';

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({
    accessToken: null, tenantId: 'tenant', userId: 'admin', hasPermission: () => true,
  }),
}));
vi.mock('@/lib/toast', () => ({notify:{success:vi.fn(),error:vi.fn()}}));
afterEach(() => vi.unstubAllGlobals());

it('reads and selects staged fields after reloading a cookie session without a JS token', async () => {
  const drafts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
    if (init.method === 'POST') {
      const draft = {id:'field', ...JSON.parse(String(init.body))};
      drafts.push(draft);
      return Response.json({data:draft});
    }
    return Response.json({data:url.includes('/changes?') ? drafts : []});
  }));
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
    <Page />
  </QueryClientProvider>);
  await screen.findByText('No changes awaiting selection.');
  fireEvent.change(screen.getByLabelText('Field label'),{target:{value:'Pilot colour'}});
  fireEvent.click(screen.getByRole('button',{name:'Stage field'}));
  fireEvent.click(await screen.findByRole('checkbox',{name:/Pilot colour/}));
  expect(screen.getByRole('button',{name:'Request Promotion'})).toBeEnabled();
});
