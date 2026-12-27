import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DiscountRequestCard } from './DiscountRequestCard';

const mock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: {
  quotes: { get: mock.get }, finance: { get: async () => [{code:'BID', label:'Bid'}], post: mock.post },
} }));
vi.mock('@/hooks/use-quotes', () => ({
  useQuoteRevisions: (id:string) => ({ data: id ? [{ id: id + '-revision' }] : [] }),
}));

it('searches every accessible draft, requires deliberate estimates and submits separate commercial context', async () => {
  const data = Array.from({length:101}, (_,i) => ({id: 'q'+i, name:'Project '+i}));
  mock.get.mockImplementation(async (_, {params}) => ({
    page: params.page, total: 101, totalPages: 2, data: data.slice((params.page-1)*100,params.page*100),
  }));
  const onCreated = vi.fn();
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><DiscountRequestCard onCreated={onCreated} /></QueryClientProvider>);
  await screen.findByRole('option', {name:/Project 100/});
  const set = (label:string,value:string) => fireEvent.change(screen.getByLabelText(label), {target:{value}});
  set('Search drafts','project 100');
  expect(screen.queryByRole('option', {name:/Project 99/})).toBeNull();
  set('Quote','q100');
  for (const label of ['Estimated win %','Reason','Discount %']) {
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('');
  }
  set('Discount %','10');
  set('Estimated win %','70');
  set('Reason','BID');
  set('Business reason','Competitive bidding');
  const submit = screen.getByRole('button', {name:'Request approval'});
  expect(submit).toBeDisabled();
  set('Business impact','Secure second site');
  fireEvent.click(submit);
  await screen.findByText(/sent for approval/);
  expect(mock.post).toHaveBeenCalledWith('/discount-requests', {
    quoteId:'q100', requestedDiscountPercent:10, winningProbabilityIfApproved:70, reasonCode:'BID',
    reasonNotes:'Competitive bidding', businessImpact:'Secure second site', quoteRevisionId:'q100-revision',
  });
  expect(onCreated).toHaveBeenCalledOnce();
  expect(submit).toBeDisabled();
  client.clear();
});
