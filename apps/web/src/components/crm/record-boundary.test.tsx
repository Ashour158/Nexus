import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecordBoundary } from './record-boundary';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ api:{get} }));
vi.mock('next/navigation', () => ({ useParams: () => ({id:'private'}) }));

it('does not mount related queries before a successful visibility check or after a denial', async () => {
  get.mockRejectedValueOnce({status:503}).mockResolvedValueOnce({readable:false});
  const mounted = vi.fn();
  function Timeline() {
    mounted();
    return <p>Private details</p>;
  }
  render(<QueryClientProvider client={new QueryClient()}>
    <RecordBoundary collection="deals"><Timeline /></RecordBoundary>
  </QueryClientProvider>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to verify access.');
  fireEvent.click(screen.getByRole('button',{name:'Retry'}));
  expect(await screen.findByRole('heading',{name:'Record unavailable'})).toBeVisible();
  expect(get).toHaveBeenCalledTimes(2);
  expect(mounted).not.toHaveBeenCalled();
});
