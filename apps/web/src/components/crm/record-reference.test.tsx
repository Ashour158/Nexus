import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecordReference } from './record-reference';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ api: { get } }));

it('only links records confirmed readable and distinguishes an unavailable service from denied access', async () => {
  get.mockResolvedValueOnce({ readable: false })
    .mockRejectedValueOnce({ status: 503 })
    .mockResolvedValueOnce({ readable: true })
    .mockResolvedValueOnce({ firstName: 'Alex', lastName: 'Moss' });
  render(<QueryClientProvider client={new QueryClient()}>
    {['one','two','three'].map(id => <RecordReference key={id} path={'/leads/' + id} label="Lead" />)}
  </QueryClientProvider>);
  expect(await screen.findByText('Restricted record')).toBeVisible();
  expect(await screen.findByText('Record unavailable')).toBeVisible();
  expect(await screen.findByRole('link')).toHaveAttribute('href', '/leads/three');
  expect(screen.getByRole('link')).toHaveTextContent('Alex Moss');
  expect(get).toHaveBeenCalledTimes(4);
  expect(get).not.toHaveBeenCalledWith('/leads/one', expect.anything());
  expect(get).toHaveBeenCalledWith('/leads/one/visibility', expect.objectContaining({ quietAccessDenied: true }));
  get.mockResolvedValueOnce({readable:true}).mockResolvedValueOnce({firstName:'Recovered'});
  fireEvent.click(screen.getByRole('button', {name:'Retry record lookup'}));
  expect(await screen.findByRole('link', {name:'Recovered'})).toHaveAttribute('href', '/leads/two');
  expect(screen.getByText('Restricted record')).toBeVisible();
  expect(get).not.toHaveBeenCalledWith('/leads/one', expect.anything());
});
