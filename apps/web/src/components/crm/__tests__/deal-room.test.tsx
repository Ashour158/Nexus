import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DealRoomPanel } from '../DealRoomPanel';

/**
 * Drives the real component through its real data path (/api/crm/deals/:id/room*)
 * against an in-memory stand-in for crm-service, then reads the created item back
 * off the screen. If the BFF hop is missing or points at the wrong service path,
 * this fails — which is the failure the shipped panel had.
 */
function roomBackend() {
  const items: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    if (url.pathname === '/api/crm/deals/deal-1/room' && method === 'GET') {
      return json({
        success: true,
        data: {
          id: 'room-1',
          title: 'Acme — Deal Room',
          slug: 'acme',
          isPublished: false,
          buyerEmails: [],
          viewCount: 0,
          items,
          documents: [],
        },
      });
    }
    if (url.pathname === '/api/crm/deals/deal-1/room/items' && method === 'POST') {
      const item = {
        id: `item-${items.length + 1}`,
        title: body.title,
        owner: body.owner,
        ownerName: body.ownerName ?? null,
        dueDate: body.dueDate ?? null,
        completedAt: null,
        position: items.length,
      };
      items.push(item);
      return json({ success: true, data: item }, 201);
    }
    return json({ success: false, error: { code: 'NOT_FOUND' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { items, fetchMock };
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DealRoomPanel dealId="deal-1" />
    </QueryClientProvider>
  );
}

describe('DealRoomPanel', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows an item created through the API on the deal', async () => {
    const backend = roomBackend();
    const user = userEvent.setup();
    renderPanel();

    await waitFor(() => expect(screen.getByText('Deal Room')).toBeInTheDocument());

    await user.type(screen.getByPlaceholderText('Add action item…'), 'Send the pricing sheet');
    await user.click(screen.getByRole('button', { name: 'Add action item' }));

    await waitFor(() => expect(screen.getByText('Send the pricing sheet')).toBeInTheDocument());
    expect(backend.items).toHaveLength(1);
    expect(backend.fetchMock).toHaveBeenCalledWith(
      '/api/crm/deals/deal-1/room/items',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('says the plan is unavailable instead of rendering nothing when the room fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      )
    );
    renderPanel();

    await waitFor(() =>
      expect(screen.getByText('Mutual action plan unavailable')).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
