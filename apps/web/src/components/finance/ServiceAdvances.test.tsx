import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Invoice } from '@/hooks/use-invoices';
import { ServiceAdvances } from './ServiceAdvances';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: { post } } }));
afterEach(() => { cleanup(); post.mockReset(); });
function open(actor: string, review = true, status = 'DRAFT') {
  const invoice = { id: 'invoice', currency:'KWD', status, serviceAdvances: [
    { id:'deposit', reference:'REF-1', recordedBy:'recorder', status:'PENDING', amount:'5.125', currency:'KWD', receivedAt:'2026-01-01T09:00:00Z' },
  ] } as Invoice;
  render(<QueryClientProvider client={new QueryClient()}><ServiceAdvances invoice={invoice} actor={actor} canReview={review} /></QueryClientProvider>);
}
it('prevents self verification and excess precision', () => {
  open('recorder');
  expect(screen.queryByText('Verify deposit')).toBeNull();
  fireEvent.change(screen.getByLabelText(/Amount/), {target:{value:'1.1234'}});
  fireEvent.change(screen.getByLabelText(/Received at/), {target:{value:'2026-01-01T09:00'}});
  fireEvent.submit(screen.getByText('Record deposit').closest('form')!);
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByRole('status').textContent).toContain('3 decimal');
});
it('requires review permission', () => {
  open('other', false);
  expect(screen.queryByText('Verify deposit')).toBeNull();
});
it('records the supported currency without rounding', async () => {
  open('recorder');
  fireEvent.change(screen.getByLabelText(/Amount/), {target:{value:'1.123'}});
  fireEvent.change(screen.getByLabelText(/Bank reference/), {target:{value:'REF-2'}});
  fireEvent.change(screen.getByLabelText(/Received at/), {target:{value:'2026-01-01T09:00'}});
  fireEvent.click(screen.getByText('Record deposit'));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/invoices/invoice/service-advances',
    expect.objectContaining({amount:'1.123',currency:'KWD',reference:'REF-2'})));
});
it.each([['Verify deposit','VERIFIED'], ['Cancel deposit','CANCELLED']])('requires independent reason for %s', async (label, decision) => {
  open('reviewer');
  fireEvent.change(screen.getByLabelText('Review reason'), {target:{value:'Reviewed statement'}});
  fireEvent.click(screen.getByText(label));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/invoices/invoice/service-advances/deposit/decision',
    {decision, reason:'Reviewed statement'}));
});
it('locks receipts after issue', () => {
  open('reviewer', true, 'SENT');
  expect(screen.queryByText('Record deposit')).toBeNull();
  expect(screen.queryByText('Verify deposit')).toBeNull();
});
