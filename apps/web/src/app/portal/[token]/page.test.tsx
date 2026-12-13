import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import PortalPage from './page';

/**
 * The portal page printed every figure with a dollar sign because it called
 * formatCurrency without the quote's own currency, while the PDF the same
 * customer downloads was rendered in the right one. These tests render the
 * shipped page component against a stubbed portal context and assert on the
 * money, which is the only way this class of defect shows up.
 */

const localeState = vi.hoisted(() => ({ locale: 'en' }));
vi.mock('next-intl/server', () => ({ getLocale: async () => localeState.locale }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: unknown; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('next/image', () => ({
  default: (props: Record<string, unknown>) => <img alt="" {...props} />,
}));

vi.mock('./accept-confirm', () => ({
  AcceptQuoteForm: ({ quoteNumber, grandTotal }: { quoteNumber: string; grandTotal: string }) => (
    <div data-testid="accept-confirm">
      <span>{quoteNumber}</span>
      <span>{grandTotal}</span>
    </div>
  ),
}));

const portalContext = (currency: string | undefined) => ({
  data: {
    entityType: 'QUOTE',
    entityData: {
      quoteNumber: 'Q-2026-0042',
      status: 'SENT',
      validUntil: '2026-12-24T00:00:00.000Z',
      currency,
      subtotal: 1_000,
      discountAmount: 0,
      taxAmount: 26,
      total: 1_026,
      terms: 'Payment is due 30 days from acceptance.',
      lineItems: [{ productName: 'Advisory retainer', quantity: 1, unitPrice: 1_026, total: 1_026 }],
    },
    branding: { companyName: 'Northwind Trading', primaryColor: '#4F46E5', logoUrl: null },
  },
});

async function renderPortal(currency: string | undefined) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => portalContext(currency) }))
  );
  const ui = await PortalPage({ params: { token: 'tok-1' }, searchParams: {} });
  return render(ui);
}

describe('portal quote page currency', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    localeState.locale = 'en';
  });

  it('renders every amount in the quote currency, not dollars', async () => {
    await renderPortal('EUR');
    expect(screen.getAllByText(/€/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it('hands the confirm the figure in the quote currency', async () => {
    await renderPortal('EUR');
    const confirm = screen.getByTestId('accept-confirm');
    expect(confirm.textContent).toContain('€');
    expect(confirm.textContent).not.toContain('$');
  });

  it('keeps the page left to right until its copy is translated', async () => {
    const { container } = await renderPortal('EUR');
    // English copy inside an RTL document is what reordered the punctuation.
    expect(container.querySelector('main')?.getAttribute('dir')).toBe('ltr');
    // The terms are typed by the sender, so they decide their own direction.
    const terms = Array.from(container.querySelectorAll('p')).find((p) =>
      (p.textContent ?? '').startsWith('Payment is due')
    );
    expect(terms?.getAttribute('dir')).toBe('auto');
  });

  it('shows a bare figure rather than a dollar sign when the quote carries no currency', async () => {
    await renderPortal(undefined);
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(screen.getAllByText(/1,026/).length).toBeGreaterThan(0);
  });
});
