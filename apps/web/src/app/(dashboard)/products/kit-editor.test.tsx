import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { KitPicker } from './kit-editor';

vi.mock('@/stores/auth.store', () => ({ useAuthStore: () => true }));
vi.mock('@/hooks/use-products', () => ({ useProducts: () => ({}) }));
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: [
  { id: 'kit', name: 'Starter', isActive: true, allowItemOverride: true, currency: 'USD', items: [
    { productId: 'a', quantity: 2, product: { name: 'Core', currency: 'USD', listPrice: '10',
      customFields: { currencyPrices: [{ currency: 'EGP', listPrice: 415 }] } } },
    { productId: 'b', isOptional: true, quantity: 1, product: { name: 'Adapter', currency: 'EGP', listPrice: '25' } },
  ] },
] }) }));

it('expands only selected available items at the quote currency price', () => {
  const add = vi.fn();
  const { rerender } = render(<KitPicker currency="EGP" add={add} />);
  fireEvent.click(screen.getByText('Add kit components'));
  fireEvent.click(screen.getByRole('button'));
  expect(add).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith(expect.objectContaining({ currency: 'EGP', listPrice: '415' }), 2);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Adapter' }), 1);
  rerender(<KitPicker currency="EUR" add={add} />);
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
});
