import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import PortalPage from './page';

/**
 * The portal took its direction from the document and its formatting from a
 * default locale, so a customer whose workspace is Arabic got an English page
 * mirrored into a right-to-left layout. These assertions pin the pairing: the
 * dir attribute and the Intl output both come from the page's copy locale.
 *
 * They would fail on the previous page, which rendered no dir attribute at all
 * and formatted money with the helper's default locale.
 */

vi.mock('next/image', () => ({
  // A span, not an <img>: the mock stands in for next/image, and rendering an
  // <img> here trips @next/next/no-img-element, which the web lint runs with
  // --max-warnings=0. Nothing in these cases reads the element back.
  default: (props: Record<string, unknown>) => <span data-image-mock {...props} />,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: unknown; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('./quote-decision', () => ({
  QuoteDecision: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));

const portalContext = {
  data: {
    entityType: 'QUOTE',
    entityData: {
      quoteNumber: 'Q-2026-0042',
      status: 'SENT',
      validUntil: '2026-12-24T00:00:00.000Z',
      currency: 'EGP',
      subtotal: 12500,
      discountAmount: 750,
      taxAmount: 305,
      total: 12055,
      terms: 'Payment is due 30 days from acceptance.',
      lineItems: [{ productName: 'Advisory retainer', quantity: 1, unitPrice: 12055, total: 12055 }],
    },
    branding: { companyName: 'Northwind Trading', primaryColor: '#4F46E5', logoUrl: null },
  },
};

async function renderPortal(overrides: Record<string, unknown> = {}) {
  const context = {
    data: {
      ...portalContext.data,
      entityData: { ...portalContext.data.entityData, ...overrides },
    },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => context }))
  );
  const ui = await PortalPage({ params: Promise.resolve({ token: 'test-token' }) });
  return render(ui);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('portal page direction and formatting', () => {
  it('carries the copy locale’s direction on the page element', async () => {
    const { container } = await renderPortal();
    const main = container.querySelector('main');
    expect(main).not.toBeNull();
    expect(main?.getAttribute('dir')).toBe('ltr');
  });

  it('formats money and dates with the copy locale rather than a default', async () => {
    const { container } = await renderPortal();
    const text = (container.textContent ?? '').replace(/\u00A0/g, ' ');
    // en-US grouping, and the quote's own currency rather than the helper default.
    expect(text).toContain('EGP 12,055');
    expect(text).toContain('EGP 12,500');
    expect(text).toContain('Dec 24, 2026');
  });

  it('keeps the page left-to-right while the document is right-to-left', async () => {
    // The defect was this exact pairing: a customer whose workspace is Arabic
    // got the document direction applied to an English page.
    document.documentElement.setAttribute('dir', 'rtl');
    try {
      const { container } = await renderPortal();
      expect(document.documentElement.getAttribute('dir')).toBe('rtl');
      expect(container.querySelector('main')?.getAttribute('dir')).toBe('ltr');
    } finally {
      document.documentElement.removeAttribute('dir');
    }
  });

  it('prints the quote currency, not dollars, for a non-USD quote', async () => {
    const { container } = await renderPortal({ currency: 'SAR' });
    const text = (container.textContent ?? '').replace(/\u00A0/g, ' ');
    expect(text).toContain('SAR 12,055');
    expect(text).not.toContain('$');
  });

  it('falls back to the helper default when the quote carries no currency', async () => {
    // Stated behaviour, not a guess: absent currency prints with the helper's
    // USD default, which is what this page did before the change.
    const { container } = await renderPortal({ currency: undefined });
    expect(container.textContent ?? '').toContain('$12,055');
  });

  it('lets customer-entered terms decide their own direction', async () => {
    const { container } = await renderPortal();
    const terms = container.querySelector('p[dir="auto"]');
    expect(terms).not.toBeNull();
  });
});
