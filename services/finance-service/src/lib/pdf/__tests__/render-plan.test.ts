import { describe, expect, it, vi } from 'vitest';
import { BrowserRenderError, looksLikePdf } from '../browser-renderer.js';
import { decideRender, renderRevenueDocumentWithFallback } from '../render-plan.js';
import type { RevenueDocumentModel } from '../revenue-document.js';

const PDF = Buffer.from('%PDF-1.4\nfake\n%%EOF\n');

function model(overrides: Partial<RevenueDocumentModel> = {}): RevenueDocumentModel {
  return {
    kind: 'QUOTE',
    number: 'Q-1',
    status: 'DRAFT',
    currency: 'EGP',
    issueDate: '2026-12-10',
    seller: { name: 'Nexus' },
    buyer: { name: 'Delta Logistics SAE' },
    lines: [{ description: 'Licence', quantity: 1, unitPrice: 10, total: 10 }],
    subtotal: 10,
    taxTotal: 0,
    total: 10,
    ...overrides,
  };
}

const inProcess = () => PDF;

describe('decideRender', () => {
  it('keeps a plain English document in-process', () => {
    expect(decideRender(model(), 'en-GB', { browserConfigured: true })).toEqual({
      renderer: 'in-process',
      direction: 'ltr',
    });
  });

  it('sends a right-to-left document to the browser', () => {
    expect(decideRender(model(), 'ar-EG', { browserConfigured: true })).toEqual({
      renderer: 'browser',
      direction: 'rtl',
      trigger: 'rtl-locale',
    });
  });

  it('sends an English document carrying Arabic text to the browser', () => {
    const decision = decideRender(model({ buyer: { name: 'شركة دلتا' } }), 'en-GB', {
      browserConfigured: true,
    });
    expect(decision.renderer).toBe('browser');
    expect(decision.trigger).toBe('unrepresentable-text');
    expect(decision.direction).toBe('ltr');
  });

  it('can be told to keep non-ASCII documents in-process', () => {
    const decision = decideRender(model({ buyer: { name: 'شركة دلتا' } }), 'en-GB', {
      browserConfigured: true,
      routeUnrepresentableToBrowser: false,
    });
    expect(decision.renderer).toBe('in-process');
  });

  it('reports degradation when no browser is configured', () => {
    expect(decideRender(model(), 'ar-EG', { browserConfigured: false })).toEqual({
      renderer: 'in-process',
      direction: 'rtl',
      trigger: 'rtl-locale',
      degraded: 'browser-not-configured',
    });
  });
});

describe('renderRevenueDocumentWithFallback', () => {
  it('returns the browser PDF when the browser works', async () => {
    const render = vi.fn(async (_html: string) => Buffer.from("%PDF-1.7\nreal\n%%EOF"));
    const result = await renderRevenueDocumentWithFallback(model(), 'ar-EG', {
      browser: { render },
      inProcess,
    });
    expect(result.renderer).toBe('browser');
    expect(result.degraded).toBeUndefined();
    expect(result.pdf.subarray(0, 8).toString()).toBe('%PDF-1.7');
    expect(render).toHaveBeenCalledOnce();
    // The HTML handed over is the right-to-left one.
    expect(render.mock.calls[0][0]).toContain('dir="rtl"');
  });

  it('falls back to the in-process renderer when the browser is unavailable', async () => {
    const result = await renderRevenueDocumentWithFallback(model(), 'ar-EG', {
      browser: {
        render: async () => {
          throw new BrowserRenderError('browser-unavailable', 'connection refused');
        },
      },
      inProcess,
    });
    expect(result.renderer).toBe('in-process');
    expect(result.degraded).toBe('browser-unavailable');
    expect(result.direction).toBe('rtl');
    expect(looksLikePdf(result.pdf)).toBe(true);
  });

  it('treats a non-PDF response as a failure, not a document', async () => {
    const result = await renderRevenueDocumentWithFallback(model(), 'ar-EG', {
      browser: { render: async () => Buffer.from('<html>502 Bad Gateway</html>') },
      inProcess,
    });
    expect(result.renderer).toBe('in-process');
    expect(result.degraded).toBe('browser-bad-response');
    expect(result.pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('maps an unexpected throw to browser-failed', async () => {
    const result = await renderRevenueDocumentWithFallback(model(), 'ar-EG', {
      browser: {
        render: async () => {
          throw new Error('socket hang up');
        },
      },
      inProcess,
    });
    expect(result.degraded).toBe('browser-failed');
  });

  it('never calls the browser for a plain English document', async () => {
    const render = vi.fn(async (_html: string) => PDF);
    const result = await renderRevenueDocumentWithFallback(model(), 'en', {
      browser: { render },
      inProcess,
    });
    expect(render).not.toHaveBeenCalled();
    expect(result.renderer).toBe('in-process');
    expect(result.degraded).toBeUndefined();
  });
});
