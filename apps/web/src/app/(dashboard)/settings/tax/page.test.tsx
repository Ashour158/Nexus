import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TaxSettingsPage from './page';

/**
 * The unit, both ways, on the page itself. `TaxRate.rate` is stored as a fraction
 * (0.15 = 15%); this page used to post what the person typed (15) and print the stored
 * number with a "%" after it, so a tenant configuring VAT here taxed every quote at
 * 1500%. The form works in percent; what it POSTs and what the list prints both go
 * through lib/tax-rate.
 *
 * Assert the add form's starting rate independently of the saved rates.
 */
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function renderPage(posts: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/tax-rates')) {
        posts.push(JSON.parse(String(init.body)));
        return json({ success: true, data: {} });
      }
      if (url.endsWith('/tax-zones')) return json({ success: true, data: [{ id: 'z1', name: 'KSA', country: 'SA' }] });
      if (url.endsWith('/tax-rates'))
        return json({
          success: true,
          data: [
            { id: 'r1', zoneId: 'z1', name: 'Standard VAT', code: 'KSA_VAT', rate: 0.15 },
            { id: 'r2', zoneId: 'z1', name: 'Sales tax', code: 'US', rate: 0.0825 },
            { id: 'r3', zoneId: 'z1', name: 'Zero rated', code: 'ZERO', rate: 0 },
          ],
        });
      return json({ success: true, data: [] });
    })
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TaxSettingsPage />
    </QueryClientProvider>
  );
}

describe('tax settings page rate unit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists stored fractions as percentages', async () => {
    renderPage([]);
    expect(await screen.findByText(/Standard VAT — 15% \(KSA_VAT\)/)).toBeInTheDocument();
    expect(screen.getByText(/Sales tax — 8\.25% \(US\)/)).toBeInTheDocument();
    expect(screen.getByText(/Zero rated — 0% \(ZERO\)/)).toBeInTheDocument();
    expect(screen.queryByText(/1500%/)).not.toBeInTheDocument();
  });

  it('shows 15 in the rate input and posts the stored fraction 0.15', async () => {
    const posts: Array<Record<string, unknown>> = [];
    renderPage(posts);
    const input = (await screen.findByLabelText('Rate (%)')) as HTMLInputElement;
    expect(input.value).toBe('15');

    const user = userEvent.setup();
    await screen.findByRole('option', { name: 'KSA' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Tax zone' }), 'z1');
    await user.type(screen.getByPlaceholderText('Standard VAT'), 'VAT');
    await user.click(screen.getByRole('button', { name: 'Add Rate' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ zoneId: 'z1', rate: 0.15 });
  });

  it('uses a two-letter tax jurisdiction independently of the selected rate zone', async () => {
    renderPage([]);
    const country = await screen.findByRole('combobox', { name: 'VAT country' });
    await userEvent.setup().selectOptions(country, 'EG');
    expect(country).toHaveValue('EG');
    expect(screen.getByRole('combobox', { name: 'Tax zone' })).not.toHaveValue('EG');
  });

  it('typing 8.25 posts 0.0825', async () => {
    const posts: Array<Record<string, unknown>> = [];
    renderPage(posts);
    const input = await screen.findByLabelText('Rate (%)');
    const user = userEvent.setup();
    await user.clear(input);
    await user.type(input, '8.25');
    await screen.findByRole('option', { name: 'KSA' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Tax zone' }), 'z1');
    await user.type(screen.getByPlaceholderText('Standard VAT'), 'VAT');
    await user.click(screen.getByRole('button', { name: 'Add Rate' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.rate).toBe(0.0825);
  });
});

it('keeps the editor open and reports an empty tax zone inline', async () => {
  renderPage([]);
  await userEvent.click(screen.getByRole('button', { name: 'Add Zone' }));
  expect(screen.getByText('Enter the tax zone name.')).toBeInTheDocument();
  expect(screen.getByText('Tax Settings')).toBeInTheDocument();
});
