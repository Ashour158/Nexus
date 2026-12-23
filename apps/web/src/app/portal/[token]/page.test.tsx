import { render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST } from '../../api/portal/[token]/route';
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

const portalContext = {
  data: {
    entityType: 'QUOTE',
    entityData: {
      quoteNumber: 'Q-2026-0042',
      status: 'SENT', version: 2,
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

  it('withholds figures without the quote currency', async () => {
    const { container } = await renderPortal({ currency: undefined });
    expect(container.textContent).toContain('Quote temporarily unavailable');
  });

  it('shows the line discount for all units', async () => {
    await renderPortal({ lineItems: [{ quantity: 2, unitPrice: 500, listPrice: 600, discountAmount: 100 }] });
    expect(screen.getByText(/EGP\s*200/)).toBeInTheDocument();
  });

  it('lets customer-entered terms decide their own direction', async () => {
    const { container } = await renderPortal();
    const terms = container.querySelector('p[dir="auto"]');
    expect(terms).not.toBeNull();
  });
});

const quote = {
  status: 'VIEWED', quoteNumber: 'Q-42', version: 2, currency: 'EGP', subtotal: 440000, total: 440000,
  lineItems: [{ quantity: 1, unitPrice: 440000, total: 440000 }],
};
const context = { params: Promise.resolve({ token: 'sample' }) };

async function open(entityData: unknown) {
  const send = vi.fn().mockResolvedValueOnce(Response.json({
    data: { entityType: 'QUOTE', entityData, branding: {} },
  }));
  vi.stubGlobal('fetch', send);
  render(await PortalPage(context));
  return send;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('Shared quote', () => {
  it.each([['superseded', 'Quote no longer available'], ['accepted', 'Quote accepted']])(
    'shows a read-only receipt after %s', async (decision, heading) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { entityType: 'RECEIPT', decision } })));
      render(await PortalPage(context));
      expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
      expect(screen.getByText(/Reference Q-/)).toBeInTheDocument();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByText(/pending/i)).toBeNull();
    }
  );

  it('keeps EGP on line and totals, then retries only the original decision', async () => {
    const send = await open(quote);
    expect(screen.getAllByText(/EGP\s*440,000/).length).toBeGreaterThan(2);
    expect(screen.queryByText(/\$440,000/)).toBeNull();
    send.mockResolvedValueOnce(Response.json({ confirmed: false }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ confirmed: true }));
    fireEvent.click(screen.getByText('Accept Quote'));
    await screen.findByText(/Confirmation from Finance is pending/);
    expect(screen.queryByText('Reject Quote')).toBeNull();
    fireEvent.click(screen.getByText('Retry acceptance'));
    await screen.findByText('Quote accepted.');
    expect(screen.queryByText(/VIEWED|SENT/)).toBeNull();
    expect(send.mock.calls[1]?.[1].body).toEqual(send.mock.calls[2]?.[1].body);
  });

  it.each([null, { ...quote, total: null }, { ...quote, currency: '' }, { ...quote, lineItems: [] }])(
    'withholds actions on incomplete quote %j', async value => {
      await open(value);
      expect(screen.getByText('Quote temporarily unavailable')).toBeInTheDocument();
      expect(screen.queryByRole('button')).toBeNull();
    }
  );

  it.each([{ ...quote, status: 'ACCEPTED' }, { ...quote, expiresAt: '2000-01-01T00:00:00.000Z' }])(
    'does not allow a decision for a closed quote %j', async value => {
      await open(value);
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByText('Download PDF')).toBeInTheDocument();
    }
  );

  it('does not treat a portal receipt as Finance confirmation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      success: true, data: { accepted: true, statusFlipped: false },
    })));
    const response = await POST(new Request('http://localhost/api/portal/sample', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'accept', version: 2 }),
    }), context);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ confirmed: false });
  });

  const decide = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/portal/sample', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), context);
  const forwarded = (fetchMock: ReturnType<typeof vi.fn>) => JSON.parse(fetchMock.mock.calls[0]![1].body as string);

  it('forwards the signer attestation with an acceptance', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ success: true, data: { statusFlipped: true } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await decide({ action: 'accept', version: 2, signerName: ' Mona Adel ', signerTitle: 'Procurement Lead',
      signedAt: '2026-12-21T10:00:00.000Z' });
    expect(response.status).toBe(200);
    expect(forwarded(fetchMock)).toEqual({ version: 2, signerName: 'Mona Adel', signerTitle: 'Procurement Lead',
      signedAt: '2026-12-21T10:00:00.000Z' });
  });

  it('forwards the reason with a rejection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ success: true, data: { statusFlipped: true } }));
    vi.stubGlobal('fetch', fetchMock);
    await decide({ action: 'reject', version: 2, reason: 'Budget moved' });
    expect(forwarded(fetchMock)).toEqual({ version: 2, reason: 'Budget moved' });
  });

  it.each([{ signedAt: 'yesterday' }, { signerName: 'x'.repeat(201) }, { signerTitle: 42 }])(
    'refuses malformed acceptance evidence %j instead of dropping it', async extra => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      expect((await decide({ action: 'accept', version: 2, ...extra })).status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});
