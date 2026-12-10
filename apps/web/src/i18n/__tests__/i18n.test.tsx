import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import en from '../../../messages/en.json';
import ar from '../../../messages/ar.json';
import { I18nProvider, useT, useDirection } from '../provider';
import { directionFor, resolveLocale, isRTL, locales } from '../config';
import { LocaleSwitcher } from '@/components/ui/locale-switcher';

type Flat = Record<string, unknown>;

function flatten(node: unknown, prefix = '', out: Flat = {}): Flat {
  if (node && typeof node === 'object' && !Array.isArray(node)) {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
  } else {
    out[prefix] = node;
  }
  return out;
}

const EN = flatten(en);
const AR = flatten(ar);

describe('locale configuration', () => {
  it('resolves regional tags and unknown values to a supported locale', () => {
    expect(resolveLocale('ar-EG')).toBe('ar');
    expect(resolveLocale('AR')).toBe('ar');
    expect(resolveLocale('fr-FR')).toBe('en');
    expect(resolveLocale(undefined)).toBe('en');
    expect(resolveLocale('')).toBe('en');
  });

  it('maps direction from the locale, not from a separate flag', () => {
    expect(directionFor('ar')).toBe('rtl');
    expect(directionFor('en')).toBe('ltr');
    expect(isRTL('ar-EG')).toBe(true);
    expect(locales).toEqual(['en', 'ar']);
  });
});

describe('message catalogs', () => {
  it('has the same keys in Arabic and English', () => {
    const missingInAr = Object.keys(EN).filter((k) => !(k in AR));
    const missingInEn = Object.keys(AR).filter((k) => !(k in EN));
    expect(missingInAr).toEqual([]);
    expect(missingInEn).toEqual([]);
  });

  it('has no untranslated placeholder or empty Arabic values', () => {
    const broken = Object.entries(AR).filter(([, value]) => {
      if (typeof value !== 'string') return true;
      const v = value.trim();
      // A '?' run is the signature of a catalog that was encoded to a lossy
      // charset on the way in — the exact corruption this catalog was rebuilt to
      // remove.
      return v.length === 0 || /\?{2,}/.test(v);
    });
    expect(broken).toEqual([]);
  });

  it('translates the navigation and permission copy the shell depends on', () => {
    for (const key of ['nav.dashboard', 'nav.quotes', 'nav.settings', 'states.permissionTitle', 'a11y.skipToContent']) {
      expect(typeof AR[key]).toBe('string');
      expect(AR[key]).not.toBe(EN[key]);
    }
  });

  it('keeps ICU placeholders that exist in English', () => {
    const placeholders = (s: string) => (s.match(/\{(\w+)\}/g) ?? []).sort();
    const drifted = Object.keys(EN)
      .filter((k) => typeof EN[k] === 'string' && typeof AR[k] === 'string')
      .filter((k) => placeholders(EN[k] as string).join() !== placeholders(AR[k] as string).join());
    expect(drifted).toEqual([]);
  });
});

function Probe() {
  const t = useT();
  const dir = useDirection();
  return (
    <div data-testid="probe" dir={dir}>
      <span>{t('nav.dashboard')}</span>
      <span>{t('states.permissionTitle')}</span>
      <span>{t('missing.key', undefined, 'Fallback copy')}</span>
    </div>
  );
}

describe('provider', () => {
  it('renders Arabic copy and reports rtl for the Arabic locale', () => {
    render(
      <I18nProvider locale="ar">
        <Probe />
      </I18nProvider>
    );
    const probe = screen.getByTestId('probe');
    expect(probe).toHaveAttribute('dir', 'rtl');
    expect(probe.textContent).toContain('لوحة التحكم');
    expect(probe.textContent).toContain('لا تملك صلاحية');
  });

  it('renders English copy and ltr for the English locale', () => {
    render(
      <I18nProvider locale="en">
        <Probe />
      </I18nProvider>
    );
    const probe = screen.getByTestId('probe');
    expect(probe).toHaveAttribute('dir', 'ltr');
    expect(probe.textContent).toContain('Dashboard');
  });

  it('falls back to the supplied literal when a key is missing from every catalog', () => {
    render(
      <I18nProvider locale="ar">
        <Probe />
      </I18nProvider>
    );
    expect(screen.getByTestId('probe').textContent).toContain('Fallback copy');
  });

  it('translates without a provider, using English, so isolated renders never throw', () => {
    render(<Probe />);
    const probe = screen.getByTestId('probe');
    expect(probe).toHaveAttribute('dir', 'ltr');
    expect(probe.textContent).toContain('Dashboard');
  });
});

describe('LocaleSwitcher', () => {
  it('marks the active locale and exposes both options as buttons', async () => {
    render(
      <I18nProvider locale="ar">
        <LocaleSwitcher />
      </I18nProvider>
    );
    const arabic = screen.getByRole('button', { name: 'ع' });
    const english = screen.getByRole('button', { name: 'EN' });
    expect(arabic).toHaveAttribute('aria-pressed', 'true');
    expect(english).toHaveAttribute('aria-pressed', 'false');
    expect(arabic).toHaveAttribute('lang', 'ar');
  });

  it('writes the locale cookie and mirrors the document direction on switch', async () => {
    const user = userEvent.setup();
    render(
      <I18nProvider locale="en">
        <LocaleSwitcher />
      </I18nProvider>
    );
    await user.click(screen.getByRole('button', { name: 'ع' }));
    expect(document.cookie).toContain('NEXUS_LOCALE=ar');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('ar');
  });
});
