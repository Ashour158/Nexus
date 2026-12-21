import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import NewQuotePage from './page';

vi.mock('next/navigation', () => ({ useRouter: () => ({}), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/hooks/use-products', () => ({ useProducts: () => ({ isSuccess: true, data: { data: [] } }) }));
vi.mock('@/hooks/use-deal-products', () => ({ useDealProducts: () => ({ isSuccess: true, data: [] }) }));
vi.mock('@/hooks/use-quotes', () => ({ useCpqPrice: () => ({}), useCreateQuote: () => ({}) }));
vi.mock('@/lib/api-client', () => ({ apiClients: {
  finance: { get: async () => [{ id: 'template', name: 'Annual terms' }] },
  crm: { get: async (path: string, { params }: { params: { search?: string; accountId?: string } }) => {
    if (path === '/deals') return { data: [{ id: 'deal', name: 'Renewal', currency: 'USD', accountId: 'account' }] };
    return { data: params.accountId === 'account' && params.search === 'Mona' ? [{ id: 'buyer', firstName: 'Mona' }] : [] };
  } },
} }));

it('uses unwrapped template rows and searches buyers within the deal account', async () => {
  render(<QueryClientProvider client={new QueryClient()}><NewQuotePage /></QueryClientProvider>);
  await screen.findByText('Renewal');
  fireEvent.change(screen.getByLabelText('Select deal'), { target: { value: 'deal' } });
  expect(await screen.findByText('Annual terms')).toBeInTheDocument();
  expect(await screen.findByText(/No buyers available/)).toBeInTheDocument();
  expect(screen.getByText('Next step').closest('button')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Search account contacts'), { target: { value: 'Mona' } });
  await screen.findByText('Mona');
  fireEvent.change(screen.getByLabelText(/Buyer receiving/), { target: { value: 'buyer' } });
  fireEvent.click(screen.getByText('Next step'));
  expect(await screen.findByText('Open the product catalog')).toHaveAttribute('href', '/products');
});
