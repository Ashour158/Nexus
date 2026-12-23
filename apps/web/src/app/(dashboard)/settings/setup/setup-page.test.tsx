import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nProvider } from '@/i18n/provider';
import { useAuthStore } from '@/stores/auth.store';
import SetupPage from './page';

// The global test setup stubs the auth store with hasPermission: () => true, which
// is precisely the mock that hides a permission bug. This file signs in as real
// roles through the real store's permission matrix instead.
vi.unmock('@/stores/auth.store');

/**
 * The setup screen is a write surface, so the test signs in as a real role
 * rather than only stubbing a status: a sales rep has no settings:update and
 * must see a permission state, and an admin whose request is refused anyway
 * must see the refusal, never a "created" manifest.
 *
 * The network boundary is stubbed (no stack is up in this environment); what is
 * exercised for real is the page, the auth store's permission matrix, and the
 * rendering of each outcome.
 */

const TEMPLATES = {
  data: [
    {
      id: 'services',
      name: 'Services business',
      nameAr: 'شركة خدمات',
      description: 'Consulting or agency: pipeline, accounts, reports.',
      fits: 'You sell hours or projects.',
      creates: ['Pipeline: Sales', 'Record types: clients, engagements'],
    },
  ],
};

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <I18nProvider locale="en">
      <QueryClientProvider client={client}>
        <SetupPage />
      </QueryClientProvider>
    </I18nProvider>
  );
}

function signIn(roles: string[], permissions: string[]) {
  useAuthStore.setState({
    accessToken: 'test-token',
    tenantId: 'tenant-1',
    roles,
    permissions,
    userId: 'user-1',
    email: 'someone@example.com',
    displayName: 'Someone',
  });
}

describe('guided setup screen', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/finance/currencies') {
          return Response.json({data:[{code:'USD',isBase:true,isActive:true}]});
        }
        if (url.pathname === '/api/setup/apply-template' && (init?.method ?? 'GET') === 'GET') {
          return new Response(JSON.stringify(TEMPLATES), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.pathname === '/api/setup/apply-template' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              success: false,
              error: { message: 'Missing permission: settings:update' },
            }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ success: true, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clearSession();
  });

  it('shows a non-admin a permission state instead of the apply controls', async () => {
    signIn(['SALES_REP'], ['deals:read', 'deals:update']);
    renderPage();

    await waitFor(() =>
      expect(screen.getByText("You don't have access to this page")).toBeInTheDocument()
    );
    expect(screen.queryByRole('button', { name: /Apply this template/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Services business')).not.toBeInTheDocument();
  });

  it('lets a settings administrator preview templates without creating pipelines', async () => {
    signIn(['ADMIN'], ['*']);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('radio', { name: /Services business/i }));
    expect(screen.getByRole('button', { name: /Super administrator required/i })).toBeDisabled();
  });

  it('shows a super administrator the templates and, once one is chosen, the apply control', async () => {
    signIn(['SUPER_ADMIN'], ['*']);
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText('Services business')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Apply this template/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /Services business/i }));
    expect(screen.getByRole('button', { name: /Apply this template/i })).toBeInTheDocument();
  });

  it('surfaces a refused apply instead of a created manifest', async () => {
    // settings:update is present client-side, but the server refuses anyway
    // (a stale grant, a proxy, a route that has moved). The screen must not
    // claim anything was created.
    signIn(['SUPER_ADMIN'], ['settings:update']);
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText('Services business')).toBeInTheDocument());
    await user.click(screen.getByRole('radio', { name: /Services business/i }));
    await user.click(screen.getByRole('button', { name: /Apply this template/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Missing permission: settings:update')
    );
    expect(screen.queryByText('Created in this tenant')).not.toBeInTheDocument();
    expect(screen.queryByText('Open the pipeline')).not.toBeInTheDocument();
  });
});
