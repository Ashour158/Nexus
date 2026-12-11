import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AnnotationsPanel } from '../annotations-panel';

/**
 * The write half of the silent-failure class: a comment that the server refused
 * must not look posted, and the text the user typed must still be there. Before
 * this fix the composer cleared first and the reload succeeded, so a 403 on POST
 * looked exactly like a saved comment.
 */
function mockFetch(postStatus: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

      if (method === 'POST' && url.pathname === '/api/reporting/annotations') {
        return json(
          postStatus === 403
            ? { success: false, error: { message: 'Missing permission: comments:create' } }
            : { success: true, data: { id: 'a1' } },
          postStatus
        );
      }
      if (url.pathname === '/api/reporting/annotations') return json({ data: [] });
      if (url.pathname === '/api/reporting/links') return json({ data: [] });
      return json({ data: [] });
    })
  );
}

function renderPanel() {
  return render(<AnnotationsPanel targetType="deal" targetId="deal-1" targetLabel="Acme" />);
}

describe('AnnotationsPanel comment write', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the comment and says why when the server refuses it', async () => {
    mockFetch(403);
    const user = userEvent.setup();
    renderPanel();

    const box = screen.getByPlaceholderText(/Comment on Acme/);
    await user.type(box, 'This deal looks stalled');
    await user.click(screen.getByRole('button', { name: 'Post' }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Missing permission: comments:create')
    );
    expect(box).toHaveValue('This deal looks stalled');
    expect(screen.queryByText('No comments yet. Start the discussion.')).toBeInTheDocument();
  });

  it('clears the box only after the server accepts the comment', async () => {
    mockFetch(201);
    const user = userEvent.setup();
    renderPanel();

    const box = screen.getByPlaceholderText(/Comment on Acme/);
    await user.type(box, 'Following up tomorrow');
    await user.click(screen.getByRole('button', { name: 'Post' }));

    await waitFor(() => expect(box).toHaveValue(''));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
