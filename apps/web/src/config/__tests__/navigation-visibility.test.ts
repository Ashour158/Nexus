import { describe, expect, it } from 'vitest';
import { SETUP_ITEMS, activeSetupItem } from '../setup-registry';
import { navigationVisible } from '../navigation-visibility';

describe('workspace navigation', () => {
  it.each(['slack', 'teams', 'zatca', 'webhooks'])('opens the specific %s setup item', (key) => {
    const path = '/settings/integrations/' + key;
    expect(activeSetupItem(path)?.href).toBe(path);
  });

  it('includes guided setup and preserves dynamic detail navigation', () => {
    expect(SETUP_ITEMS.some(item => item.href === '/settings/setup')).toBe(true);
    expect(activeSetupItem('/settings/users/example')?.href).toBe('/settings/users');
  });

  it.each([
    ['/commission', 'COMMISSION_TRACKER'], ['/incentives', 'COMMISSION_TRACKER'],
    ['/messages/whatsapp', 'WHATSAPP_INTEGRATION'], ['/reporting', 'ADVANCED_REPORTING'],
    ['/cadences', 'EMAIL_SEQUENCES'], ['/modules/demo', 'CUSTOM_MODULES'],
  ])('uses the workspace switch for %s', (href, key) => {
    expect(navigationVisible(href)).toBe(true);
    expect(navigationVisible(href, { [key]: false })).toBe(false);
    expect(navigationVisible('/settings/customization', { [key]: false })).toBe(true);
  });
});
