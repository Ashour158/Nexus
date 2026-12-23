import { describe, expect, it } from 'vitest';
import { externalProvidersEnabled, providerOperation } from './provider-policy.js';

describe('provider isolation', () => {
  it('requires explicit opt-in for production and respects an explicit off switch everywhere', () => {
    expect(externalProvidersEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(externalProvidersEnabled({ NODE_ENV: 'production', NEXUS_EXTERNAL_PROVIDERS_ENABLED: 'true' })).toBe(true);
    expect(externalProvidersEnabled({ NODE_ENV: 'test', NEXUS_EXTERNAL_PROVIDERS_ENABLED: 'false' })).toBe(false);
  });
  it.each([
    ['comm', 'POST', 'internal/outbox/sms-broadcast', true],
    ['comm', 'GET', 'outbox', false],
    ['integration', 'GET', 'integrations/oauth/callback', true],
    ['integration', 'POST', 'integrations/connections/:id/test', true],
    ['integration', 'POST', 'integrations/api-tokens', false],
    ['integration', 'GET', 'integrations/calendar/events', false],
    ['integration', 'POST', 'integrations/calendar/events', true],
    ['integration', 'POST', 'integrations/calendar/sync', true],
    ['integration', 'GET', 'integrations/catalog', false],
    ['integration', 'GET', 'ext/v1/contacts', false],
    ['campaign', 'POST', 'campaigns/:id/send', true],
    ['notification', 'POST', 'notifications/read-all', false],
    ['chatbot', 'POST', 'webhooks/telegram', true],
  ] as const)('checks %s %s %s', (name, method, path, disabled) => {
    expect(providerOperation(name + '-service', method, '/api/v1/' + path)).toBe(disabled);
  });
});
