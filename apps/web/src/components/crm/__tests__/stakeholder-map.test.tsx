import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StakeholderOrgChart } from '../StakeholderOrgChart';

function renderMap() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <StakeholderOrgChart dealId="deal-1" />
    </QueryClientProvider>
  );
}

function respondWith(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    )
  );
}

describe('StakeholderOrgChart', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says a 403 is a permission problem, not an empty deal', async () => {
    respondWith(403, { success: false, error: { code: 'FORBIDDEN', message: 'Forbidden' } });
    renderMap();

    await waitFor(() =>
      expect(
        screen.getByText('You do not have permission to see stakeholders on this deal.')
      ).toBeInTheDocument()
    );
    // The old behaviour: a 403 became `data ?? []` and rendered this instead.
    expect(screen.queryByText('No stakeholders mapped yet')).not.toBeInTheDocument();
  });

  it('still shows the genuine empty state when the deal really has no stakeholders', async () => {
    respondWith(200, { success: true, data: [] });
    renderMap();

    await waitFor(() => expect(screen.getByText('No stakeholders mapped yet')).toBeInTheDocument());
  });

  it('offers a retry when the request fails for another reason', async () => {
    respondWith(500, { success: false, error: { message: 'boom' } });
    renderMap();

    await waitFor(() => expect(screen.getByText('Stakeholders could not be loaded.')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
