import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { server } from '@/test/msw/server';
import { setupMsw } from '@/test/msw/setup-msw';
import NotificationsPage from './page';

/**
 * A dead notification service, a refused request and a quiet inbox used to look
 * identical on this screen: `data?.data ?? []` with no error branch meant all
 * three rendered the bell and "No notifications yet". Each state is asserted
 * separately here, and the write half is asserted too, because "Mark all read"
 * used to do nothing visible when the server refused it.
 */
// Without this the file imported `server` and never started it, so no request
// was ever intercepted: the page's fetch failed, every case rendered the error
// branch, and the 500 test passed for the wrong reason while the four that
// needed a real response failed.
setupMsw();

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NotificationsPage />
    </QueryClientProvider>
  );
}

const oneUnread = {
  id: 'n1',
  type: 'deal_won',
  title: 'Deal won',
  body: 'Acme signed',
  isRead: false,
  createdAt: new Date().toISOString(),
};

function listReturns(status: number, items: unknown[] = []) {
  server.use(
    http.get('*/notifications', () =>
      status === 200
        ? HttpResponse.json({
            success: true,
            data: { data: items, total: items.length, page: 1, limit: 50, totalPages: 1 },
          })
        : HttpResponse.json({ success: false, error: { message: 'boom' } }, { status })
    )
  );
}

describe('notifications screen', () => {
  it('shows missed callback alerts even when the inbox is empty', async () => {
    server.use(http.get('*/notifications', ({ request }) => {
      expect(new URL(request.url).searchParams.get('callbacks')).toBe('true');
      return HttpResponse.json({ success: true, data: { data: [], callbacks: { more: false, items: [
        { id: 't', title: 'Follow up with Hana', dueAt: new Date().toISOString(), sentAt: null, status: 'missed' },
      ] } } });
    }));
    renderPage();
    expect(await screen.findByText('Alert missed')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Review follow-up tasks' })).toHaveAttribute('href', '/tasks');
  });

  it('says the service is unreachable instead of showing an empty inbox', async () => {
    listReturns(500);
    renderPage();

    await waitFor(() =>
      expect(screen.getByText("Couldn't reach the notification service.")).toBeInTheDocument()
    );
    expect(screen.queryByText('No notifications yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/i })).toBeInTheDocument();
  });

  it('says permission is the problem on a 403, not that the inbox is empty', async () => {
    listReturns(403);
    renderPage();

    await waitFor(() =>
      expect(screen.getByText("You don't have permission to see notifications")).toBeInTheDocument()
    );
    expect(screen.queryByText('No notifications yet')).not.toBeInTheDocument();
  });

  it('shows the empty state only for a real empty response', async () => {
    listReturns(200, []);
    renderPage();

    await waitFor(() => expect(screen.getByText('No notifications yet')).toBeInTheDocument());
  });

  it('lists notifications when the request succeeds', async () => {
    listReturns(200, [oneUnread]);
    renderPage();

    await waitFor(() => expect(screen.getByText('Deal won')).toBeInTheDocument());
    expect(screen.queryByText('No notifications yet')).not.toBeInTheDocument();
  });

  it('says so when mark-all-read is refused, instead of doing nothing', async () => {
    listReturns(200, [oneUnread]);
    server.use(
      http.post('*/notifications/read-all', () =>
        HttpResponse.json(
          { success: false, error: { message: 'Missing permission: notifications:write' } },
          { status: 403 }
        )
      )
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText('Deal won')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /Mark all read/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'You do not have permission to change notifications.'
      )
    );
  });
});
