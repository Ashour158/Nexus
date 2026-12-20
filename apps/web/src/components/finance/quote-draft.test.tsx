import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { QuoteRevision } from '@/hooks/use-quotes';
import { dealQuoteLines, pricingItems } from './deal-quote-lines';
import { RevisionComparison } from './revision-comparison';
import { LiveMarginPreviewCard } from './LiveMarginPreviewCard';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { quotes: { get } } }));
afterEach(() => vi.unstubAllGlobals());

it('preserves negotiated prices and separate lines without silently converting currencies', () => {
  const line = { id: 'x', productId: 'sku', name: 'Plan', unitPrice: 100, quantity: 2, discountPercent: 12, lineTotal: 176, currency: 'USD' };
  const lines = dealQuoteLines([line, { ...line, id: 'y', discountPercent: 0 }, { ...line, currency: 'EGP' }, { ...line, productId: null }], 'USD');
  expect(lines.map(row => row.key)).toEqual(['deal:x', 'deal:y']);
  expect(pricingItems(lines).map(row => row.manualOverridePrice)).toEqual([88, 100]);
});

it('requests comparisons on demand, restricts the field list and switches version pairs', async () => {
  get.mockResolvedValue({ changed: [{ field: 'total', from: 100, to: 200 }, { field: 'cost', to: 'hidden' }] });
  const revisions: QuoteRevision[] = [1, 2, 3].map(version => ({
    version, id: String(version), snapshot: { currency: 'USD' }, quoteId: 'q', status: 'DRAFT',
    createdAt: '2026-01-01T00:00:00Z', reason: 'Repriced',
  }));
  render(<QueryClientProvider client={new QueryClient()}><RevisionComparison quoteId="q" revisions={revisions} /></QueryClientProvider>);
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Compare revisions/i }));
  expect(await screen.findByText('USD 100')).toBeInTheDocument();
  expect(screen.getByText('USD 200')).toBeInTheDocument();
  expect(screen.queryByText('hidden')).toBeNull();
  expect(get).toHaveBeenCalledWith('/quotes/q/versions/2/diff', expect.objectContaining({ params: { against: 3 } }));
  fireEvent.change(screen.getByLabelText('Earlier revision'), { target: { value: '1' } });
  expect(get).toHaveBeenLastCalledWith('/quotes/q/versions/1/diff', expect.objectContaining({ params: { against: 3 } }));
});

it('simulates only the latest draft and shows approval before save', async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    data: { simulation: { marginHealth: 'AMBER', approverRole: 'Director', warnings: [] } },
  }) });
  vi.stubGlobal('fetch', request);
  const card = (quantity: number) => <LiveMarginPreviewCard live accountId="a" currency="USD" paymentTerms="NET_30"
    appliedPromos={['EARLY']} items={[{ productId: 'sku', quantity }]} />;
  const view = render(card(1));
  view.rerender(card(2));
  expect(await screen.findByText(/Approver: Director/, {}, { timeout: 4000 })).toBeInTheDocument();
  expect(screen.getByText(/Margin Health: AMBER/)).toBeInTheDocument();
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.parse(request.mock.calls[0]?.[1].body)).toMatchObject({ items: [{ quantity: 2 }], appliedPromos: ['EARLY'] });
});
