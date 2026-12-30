import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DuplicateWarning } from './DuplicateWarning';

const request=vi.hoisted(()=>vi.fn());
vi.mock('@/lib/api-client',()=>({apiClients:{crm:{post:request}}}));
afterEach(() => vi.resetAllMocks());

it.each(['lead', 'contact'] as const)('debounces %s checks and links to the CRM match', async type => {
  request.mockResolvedValue({duplicates:[{id:'ref',name:'Alice Baker',score:92}]});
  const view = render(<DuplicateWarning type={type} email="a" />);
  view.rerender(<DuplicateWarning type={type} email="alice@example.org" />);
  expect(request).not.toHaveBeenCalled();
  expect(await screen.findByRole('link', { name: /Alice Baker/ }, { timeout: 4000 })).toHaveAttribute('href', '/' + type + 's/ref');
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('/duplicates/people',expect.objectContaining({
    type,email:'alice@example.org',
  }),expect.objectContaining({signal:expect.any(AbortSignal)}));
});
