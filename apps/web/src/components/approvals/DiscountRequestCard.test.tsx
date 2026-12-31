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

it.each([
  ['USD', '303.03', '30.30', '272.73'],
  ['USD', '303.05', '30.31', '272.74'],
  ['JPY', '305', '31', '274'],
  ['KWD', '303.005', '30.301', '272.704'],
])('previews the rounded discount before net for %s %s', async (currency, subtotal, discount, net) => {
  mock.get.mockResolvedValue({ page: 1, total: 1, totalPages: 1,
    data: [{ id: 'q', name: 'Offer', subtotal, currency }] });
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><DiscountRequestCard initialQuoteId="q" onCreated={vi.fn()} /></QueryClientProvider>);
  await screen.findByText('Subtotal ' + currency + ' ' + subtotal);
  const rate = screen.getByLabelText('Discount %');
  fireEvent.change(rate, {target:{value:'10'}});
  expect(screen.getByText('Requested discount ' + currency + ' ' + discount)).toBeVisible();
  expect(screen.getByText('Estimated net before tax ' + currency + ' ' + net)).toBeVisible();
  fireEvent.change(rate, {target:{value:'80.01'}});
  expect(screen.queryByText(/Estimated net before tax/)).toBeNull();
  expect(screen.getByRole('button', {name:'Request approval'})).toBeDisabled();
  client.clear();
});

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
  set('Search drafts','project 50');
  set('Quote','q50');
  set('Discount %','18');
  set('Estimated win %','90');
  set('Reason','BID');
  set('Business reason','Request one');
  set('Business impact','Site one');
  expect(screen.getByRole('button', {name:'Request approval'})).toBeEnabled();
  set('Search drafts','project 100');
  expect(screen.queryByRole('option', {name:/Project 99/})).toBeNull();
  set('Quote','q100');
  for (const label of ['Estimated win %','Reason','Discount %','Business reason','Business impact']) {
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

it('removes cached draft options and prevents submitting when quote access is revoked', async () => {
  mock.get.mockResolvedValue({page:1,total:1,totalPages:1,data:[{id:'d1',name:'Confidential bid'}]});
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><DiscountRequestCard onCreated={vi.fn()} /></QueryClientProvider>);
  await screen.findByRole('option',{name:/Confidential bid/});
  fireEvent.change(screen.getByLabelText('Quote'),{target:{value:'d1'}});
  mock.get.mockRejectedValue({response:{status:403}});
  await client.refetchQueries({queryKey:['quotes','approval-drafts']});
  await screen.findByText('Quotes unavailable');
  expect(screen.queryByText(/Confidential bid/)).toBeNull();
  expect(screen.getByRole('button',{name:'Request approval'})).toBeDisabled();
  client.clear();
});

it('restricts requests to drafts for the selected deal and requires improvement over the existing rate',async()=>{
  mock.get.mockResolvedValue({page:1,total:2,totalPages:1,data:[
    {id:'quote1',name:'Linked',dealId:'d1',subtotal:'1000',discountAmount:'100',currency:'USD'},
    {id:'quote2',name:'Unrelated',dealId:'d2',subtotal:'400'},
  ]});
  const client=new QueryClient();
  render(<QueryClientProvider client={client}><DiscountRequestCard dealId="d1" initialQuoteId="quote1" onCreated={vi.fn()}/></QueryClientProvider>);
  await screen.findByText(/Current discount 10.00/);
  expect(screen.queryByRole('option',{name:/Unrelated/})).toBeNull();
  const set=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}});
  set('Estimated win %','65');
  set('Reason','BID');
  set('Business reason','Pricing pressure');
  set('Business impact','Secure the award');
  set('Discount %','10');
  expect(screen.getByRole('button',{name:'Request approval'})).toBeDisabled();
  set('Discount %','10.0001');
  expect(screen.queryByText(/Estimated net before tax/)).toBeNull();
  expect(screen.getByRole('button',{name:'Request approval'})).toBeDisabled();
  set('Discount %','15');
  expect(screen.getByText(/Estimated net before tax USD 850/)).toBeInTheDocument();
  expect(screen.getByRole('button',{name:'Request approval'})).toBeEnabled();
  client.clear();
});
