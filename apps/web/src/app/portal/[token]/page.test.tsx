import { render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PortalPage from './page';
import { POST } from '../../api/portal/[token]/route';

const quote = {
  status: 'VIEWED', quoteNumber: 'Q-42', version: 2, currency: 'EGP', subtotal: 440000, total: 440000,
  lineItems: [{ quantity: 1, unitPrice: 440000, total: 440000 }],
};
const context = { params: { token: 'sample' } };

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
});
