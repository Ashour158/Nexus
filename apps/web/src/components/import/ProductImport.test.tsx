import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ProductImport } from './ProductImport';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: { post } } }));
vi.mock('./migration-wizard', () => ({ workbookFile: vi.fn() }));
vi.mock('@/stores/auth.store', () => {
  const state = { tenantId: 'tenant', userId: 'user', hasPermission: () => true };
  return { useAuthStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) };
});

it('corrects one rejected price and resubmits only that row after a partial import', async () => {
  const file = {
    name: 'products.csv', size: 140,
    arrayBuffer: async () => new TextEncoder().encode('sku,name,currency,type,listPrice,taxable\n' +
      'A,Pump,USD,PHYSICAL,5,yes\nB,Inspection,USD,SERVICE,-7,no').buffer,
  };
  post.mockResolvedValue({ id: 'new' });
  render(<QueryClientProvider client={new QueryClient()}><ProductImport /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Import products' }));
  fireEvent.change(screen.getByLabelText('Choose product file'), { target: { files: [file] } });
  fireEvent.click(await screen.findByText('Import 1 valid row'));
  await screen.findByText('0 ready · 1 imported · 1 need review');
  fireEvent.click(screen.getByRole('button', { name: 'Repair row 3' }));
  expect(screen.getByLabelText('name')).toHaveValue('Inspection');
  fireEvent.change(screen.getByLabelText('listPrice'), { target: { value: '7.55' } });
  fireEvent.click(screen.getByRole('button', { name: 'Recheck row 3' }));
  fireEvent.click(await screen.findByText('Import 1 valid row'));
  await screen.findByText('0 ready · 2 imported · 0 need review');
  expect(post).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenLastCalledWith('/products', expect.objectContaining({ sku: 'B', listPrice: 7.55, taxable: false }));
});
