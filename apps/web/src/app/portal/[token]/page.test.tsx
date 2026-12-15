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
  default: (props: Record<string, unknown>) => <img alt="" {...props} />,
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
      subtotal: 1000,
      discountAmount: 0,
      taxAmount: 26,
      total: 1026,
      terms: 'Payment is due 30 days from acceptance.',
      lineItems: [{ productName: 'Advisory retainer', quantity: 1, unitPrice: 1026, total: 1026 }],
    },
    branding: { companyName: 'Northwind Trading', primaryColor: '#4F46E5', logoUrl: null },
  },
};

async function renderPortal() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => portalContext }))
  );
  const ui = await PortalPage({ params: { token: 'test-token' } });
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
    const text = container.textContent ?? '';
    // en-US grouping and symbol: the same figure the document shows in English.
    expect(text).toContain('$1,026');
    expect(text).toContain('$1,000');
    expect(text).toContain('Dec 24, 2026');
  });

  it('lets customer-entered terms decide their own direction', async () => {
    const { container } = await renderPortal();
    const terms = container.querySelector('p[dir="auto"]');
    expect(terms).not.toBeNull();
  });
});
