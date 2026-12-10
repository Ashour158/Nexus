import { describe, expect, it } from 'vitest';
import {
  isRtlLocale,
  localeFromAcceptLanguage,
  normalizeLocale,
  primaryLanguage,
  resolveDocumentLocale,
  textDirection,
} from '../document-locale.js';
import {
  containsUnrepresentableText,
  isWriterSafeText,
  labelsFor,
  renderRevenueDocumentHtml,
} from '../html-document.js';
import type { RevenueDocumentModel } from '../revenue-document.js';

function model(overrides: Partial<RevenueDocumentModel> = {}): RevenueDocumentModel {
  return {
    kind: 'INVOICE',
    number: 'INV-2026-0001',
    status: 'SENT',
    currency: 'EGP',
    issueDate: '2026-12-10',
    seller: { name: 'Nexus Demo Trading LLC', addressLines: ['14 Corniche El Nil, Cairo'] },
    buyer: { name: 'Delta Logistics SAE' },
    lines: [{ description: 'Licence', quantity: 1, unitPrice: 1000, taxPercent: 14, total: 1000 }],
    subtotal: 1000,
    taxTotal: 140,
    total: 1140,
    ...overrides,
  };
}

describe('document locale', () => {
  it('normalises separator and case', () => {
    expect(normalizeLocale('ar_EG')).toBe('ar-EG');
    expect(normalizeLocale('AR-eg')).toBe('ar-EG');
    expect(normalizeLocale('  ')).toBeNull();
  });

  it('reads the primary subtag', () => {
    expect(primaryLanguage('ar-EG')).toBe('ar');
    expect(primaryLanguage(null)).toBe('');
  });

  it('knows the right-to-left languages', () => {
    for (const locale of ['ar', 'ar-EG', 'he', 'fa-IR', 'ur-PK', 'ps', 'ckb']) {
      expect(isRtlLocale(locale), locale).toBe(true);
      expect(textDirection(locale)).toBe('rtl');
    }
    for (const locale of ['en', 'en-GB', 'fr', 'de-DE', 'sw']) {
      expect(isRtlLocale(locale), locale).toBe(false);
      expect(textDirection(locale)).toBe('ltr');
    }
  });

  it('takes the first language from Accept-Language, ignoring q-values', () => {
    expect(localeFromAcceptLanguage('ar-EG,ar;q=0.9,en;q=0.8')).toBe('ar-EG');
    expect(localeFromAcceptLanguage('*')).toBeNull();
    expect(localeFromAcceptLanguage(null)).toBeNull();
  });

  it('prefers the explicit locale, then the header, then the tenant default', () => {
    expect(
      resolveDocumentLocale({ explicit: 'ar-EG', acceptLanguage: 'en-GB', fallback: 'en' })
    ).toBe('ar-EG');
    expect(resolveDocumentLocale({ acceptLanguage: 'ar-EG', fallback: 'en' })).toBe('ar-EG');
    expect(resolveDocumentLocale({ fallback: 'ar-EG' })).toBe('ar-EG');
    expect(resolveDocumentLocale({})).toBe('en');
  });
});

describe('html document', () => {
  it('marks a right-to-left document and uses Arabic labels', () => {
    const html = renderRevenueDocumentHtml(model(), { locale: 'ar-EG' });
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('lang="ar-EG"');
    expect(html).toContain(labelsFor('ar-EG').INVOICE);
    expect(html).toContain('INV-2026-0001');
  });

  it('marks an English document left to right', () => {
    const html = renderRevenueDocumentHtml(model(), { locale: 'en-GB' });
    expect(html).toContain('dir="ltr"');
    expect(html).toContain('INVOICE');
    expect(html).not.toContain(labelsFor('ar').INVOICE);
  });

  it('falls back to English labels for a language it has no dictionary for', () => {
    const html = renderRevenueDocumentHtml(model(), { locale: 'fr-FR' });
    expect(html).toContain('INVOICE');
    expect(html).toContain('dir="ltr"');
  });

  it('escapes everything that came from the database', () => {
    const html = renderRevenueDocumentHtml(
      model({ buyer: { name: '<script>alert(1)</script>', addressLines: ['a & b'] } }),
      { locale: 'en' }
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('a &amp; b');
  });

  it('references no external resource, because Chromium would fetch it', () => {
    const html = renderRevenueDocumentHtml(model(), { locale: 'ar-EG' });
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<img|<link|<script/i);
  });

  it('knows which text the in-process writer would lose', () => {
    expect(isWriterSafeText('Delta Logistics SAE - 9 Giza St')).toBe(true);
    expect(isWriterSafeText('شركة دلتا')).toBe(false);
    expect(containsUnrepresentableText(model())).toBe(false);
    expect(containsUnrepresentableText(model({ buyer: { name: 'شركة دلتا للخدمات' } }))).toBe(true);
    expect(containsUnrepresentableText(model({ notes: 'Zürich' }))).toBe(true);
  });
});
