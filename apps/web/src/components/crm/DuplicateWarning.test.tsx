import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DuplicateWarning } from './DuplicateWarning';

afterEach(() => vi.unstubAllGlobals());

it.each(['lead', 'contact'] as const)('debounces %s checks and links to the CRM match', async type => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    success: true, data: { duplicates: [{ id: 'ref', name: 'Alice Baker', score: 92 }] },
  }) });
  vi.stubGlobal('fetch', request);
  const view = render(<DuplicateWarning type={type} email="a" />);
  view.rerender(<DuplicateWarning type={type} email="alice@example.org" />);
  expect(request).not.toHaveBeenCalled();
  expect(await screen.findByRole('link', { name: /Alice Baker/ }, { timeout: 4000 })).toHaveAttribute('href', '/' + type + 's/ref');
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toContain('alice%40example.org');
});
