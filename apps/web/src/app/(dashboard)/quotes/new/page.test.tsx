import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import NewQuotePage from './page';

const nav = vi.hoisted(() => ({ query: '', replace: vi.fn(), lookup: vi.fn() }));
const permissions = vi.hoisted(() => ({ create: true }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: { hasPermission: (permission: string) => boolean }) => boolean) =>
    select({ hasPermission: permission => permission === 'quotes:read' || (permission === 'quotes:create' && permissions.create) }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: nav.replace }), useSearchParams: () => new URLSearchParams(nav.query) }));
const catalog = vi.hoisted(() => vi.fn().mockReturnValue({ isSuccess: true, data: { data: [] } }));
const save = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 'quote' }));
const price = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock('@/components/finance/LiveMarginPreviewCard', () => ({ LiveMarginPreviewCard: () => null }));
vi.mock('@/hooks/use-products', () => ({ useProducts: catalog }));
const dealProducts = vi.hoisted(() => vi.fn().mockReturnValue({ isSuccess: true, data: [] }));
vi.mock('@/hooks/use-deal-products', () => ({ useDealProducts: dealProducts }));
vi.mock('@/hooks/use-quotes', () => ({ useCpqPrice: () => ({
  mutateAsync: price, variables: price.mock.calls.at(-1)?.[0],
  data: { policy: { policyVersion: 1 }, totals: { subtotal: 10, discountAmount: 2, taxAmount: 0.4 }, total: 8.4,
    items: [{ productName: 'Care plan', quantity: 1, unitPrice: 8, total: 8, taxPercent: 5, taxAmount: 0.4 }],
    baseCurrency: 'EGP', baseTotal: 420, exchangeRate: 50 },
}), useCreateQuote: () => ({ mutateAsync: save }) }));
vi.mock('@/lib/api-client', () => ({ apiClients: {
  finance: { get: async (url: string, opts: unknown) => url.startsWith('/service-estimates/') ? nav.lookup(url, opts) : [
    { id: 'archived', name: 'Archived pricing', status: 'ARCHIVED' },
    { id: 'legacy', name: 'Legacy document', contentType: 'application/pdf' },
    { id: 'template', name: 'Annual terms', variables: [{ key: 'terms', value: 'Annual renewal' }, { key: 'paymentTerms', value: 'NET_60' }] }] },
  crm: { get: async (path: string, { params }: { params: { search?: string; accountId?: string } }) => {
    if (path === '/contacts/buyer') return { id: 'buyer', firstName: 'Mona', accountId: 'account' };
    if (path === '/deals') return { data: [{ id: 'deal', name: 'Renewal', currency: 'USD', accountId: 'account' }] };
    return { data: params.accountId === 'account' && params.search === 'Mona' ? [{ id: 'buyer', firstName: 'Mona' }] : [] };
  } },
} }));

it('uses unwrapped template rows and searches buyers within the deal account', async () => {
  render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
  await screen.findByText('Renewal');
  fireEvent.change(screen.getByLabelText('Select deal'), { target: { value: 'deal' } });
  expect(await screen.findByText('Annual terms')).toBeInTheDocument();
  expect(screen.queryByText('Archived pricing')).toBeNull();
  expect(screen.queryByText('Legacy document')).toBeNull();
  expect(await screen.findByText(/No buyers available/)).toBeInTheDocument();
  expect(screen.getByText('Next step').closest('button')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Search account contacts'), { target: { value: 'Mona' } });
  await screen.findByText('Mona');
  fireEvent.change(screen.getByLabelText(/Buyer receiving/), { target: { value: 'buyer' } });
  fireEvent.click(screen.getByText('Next step'));
  expect(await screen.findByText('Open the product catalog')).toHaveAttribute('href', '/products');
});

it('prices using template terms and sends the reviewed terms on creation', async () => {
  catalog.mockReturnValue({ isSuccess: true, data: { data: [{ id: 'sku', name: 'Care plan', currency: 'USD', listPrice: '10' }] } });
  render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
  await screen.findByText('Renewal');
  fireEvent.change(screen.getByLabelText('Select deal'), { target: { value: 'deal' } });
  await screen.findByText('Annual terms');
  fireEvent.change(screen.getByLabelText(/Quote template/), { target: { value: 'template' } });
  fireEvent.change(screen.getByLabelText('Search account contacts'), { target: { value: 'Mona' } });
  await screen.findByText('Mona');
  fireEvent.change(screen.getByLabelText(/Buyer receiving/), { target: { value: 'buyer' } });
  fireEvent.click(screen.getByText('Next step'));
  fireEvent.click(screen.getByRole('button', { name: /Care plan/ }));
  const quantity = screen.getByLabelText('Quantity for Care plan');
  fireEvent.change(quantity, { target: { value: '1.5' } });
  expect(screen.getByText('Next step').closest('button')).toBeDisabled();
  expect(quantity).toHaveAccessibleDescription('Enter a positive whole quantity.');
  fireEvent.change(quantity, { target: { value: '1' } });
  const priceField = screen.getByLabelText('Unit price for Care plan');
  fireEvent.change(priceField, { target: { value: '' } });
  expect(priceField).toHaveValue(null);
  expect(screen.getByText('Next step').closest('button')).toBeDisabled();
  fireEvent.change(priceField, { target: { value: '10.101' } });
  expect(screen.getByRole('alert')).toHaveTextContent('up to 2 decimal places');
  fireEvent.change(priceField, { target: { value: '10.00' } });
  fireEvent.click(screen.getByText('Next step'));
  expect(screen.getByRole('heading', { name: /CPQ pricing/ })).toHaveFocus();
  expect(screen.getByLabelText('Payment terms')).toHaveValue('NET_60');
  expect(screen.getByText(/Run CPQ to calculate discounts/)).toBeInTheDocument();
  expect(screen.queryByText(/Total:/)).toBeNull();
  fireEvent.click(screen.getByText('Run CPQ & continue'));
  const terms = await screen.findByLabelText('Terms and conditions');
  expect(screen.getByRole('heading', { name: /Review · USD/ })).toHaveFocus();
  expect(screen.getByRole('list', { name: 'Calculated quote lines' })).toHaveTextContent('1 × $8');
  expect(screen.getByText(/Tax 5%/)).toHaveTextContent('$0.40');
  expect(screen.getByText(/Base currency total/)).toHaveTextContent('50 EGP per USD');
  expect(terms).toHaveValue('Annual renewal');
  fireEvent.change(terms, { target: { value: 'Renew by written consent' } });
  fireEvent.click(screen.getByText('Create quote'));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
    templateId: 'template', paymentTerms: 'NET_60', terms: 'Renew by written consent',
  })));
});

it('offers the active deal-currency price and disables expired local prices',async()=>{
  catalog.mockReturnValue({isSuccess:true,data:{data:[{id:'sku',name:'Care',currency:'EUR',listPrice:'25',
    customFields:{currencyPrices:[{currency:'USD',listPrice:42}]}},
  {id:'other',name:'Expired',currency:'EUR',listPrice:'30',
    customFields:{currencyPrices:[{currency:'USD',listPrice:40,salesEnd:'2000-02-01'}]}}]}});
  render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
  await screen.findByText('Renewal');
  fireEvent.change(screen.getByLabelText('Select deal'),{target:{value:'deal'}});
  fireEvent.change(screen.getByLabelText('Search account contacts'),{target:{value:'Mona'}});
  await screen.findByText('Mona');
  fireEvent.change(screen.getByLabelText(/Buyer receiving/),{target:{value:'buyer'}});
  fireEvent.click(screen.getByText('Next step'));
  expect(screen.getByRole('button',{name:/Expired/})).toBeDisabled();
  fireEvent.click(screen.getByRole('button',{name:/Care.*42/}));
  expect(screen.getByRole('table').textContent).toContain('42');
});

it('explains a pricing restriction without offering a futile retry', async () => {
  dealProducts.mockReturnValue({ isError: true, error: { response: { status: 403 } } });
  try {
    render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
    await screen.findByText('Renewal');
    fireEvent.change(screen.getByLabelText('Select deal'), { target: { value: 'deal' } });
    expect(await screen.findByText(/Quote creation requires access/)).toBeInTheDocument();
    expect(screen.queryByText('retry')).not.toBeInTheDocument();
  } finally {
    dealProducts.mockReturnValue({ isSuccess: true, data: [] });
  }
});

it('does not mount the catalog or form for users without quote creation access', () => {
  permissions.create = false;
  catalog.mockClear();
  try {
    render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
    expect(screen.getByRole('alert')).toHaveTextContent('permission to create quotes');
    expect(catalog).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Select deal')).toBeNull();
  } finally { permissions.create = true; }
});

it('opens the existing Desk estimate without requiring create permission or loading a draft', async () => {
  nav.query = 'deskCaseId=example&accountId=account&contactId=buyer';
  nav.lookup.mockResolvedValue({ linked: true, quoteId: 'current' });
  permissions.create = false;
  try {
    render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/quotes/current'));
    expect(nav.lookup).toHaveBeenCalledWith('/service-estimates/by-desk/example',
      expect.objectContaining({ params: { accountId: 'account', contactId: 'buyer' } }));
    expect(screen.queryByLabelText('Select deal')).toBeNull();
  } finally { nav.query = ''; permissions.create = true; }
});

it('binds the verified Desk buyer even beyond the first page of contacts', async () => {
  nav.query = 'deskCaseId=example&accountId=account&contactId=buyer';
  nav.lookup.mockResolvedValue({ linked: false, number: 'D-3', source: { contactId: 'buyer' } });
  try {
    render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
    await screen.findByText('Renewal');
    fireEvent.change(screen.getByLabelText('Select deal'), { target: { value: 'deal' } });
    await screen.findByText('Mona');
    expect(screen.getByLabelText(/Buyer receiving/)).toHaveValue('buyer');
    expect(screen.getByLabelText(/Buyer receiving/)).toBeDisabled();
    expect(screen.queryByLabelText('Search account contacts')).toBeNull();
  } finally { nav.query = ''; }
});
