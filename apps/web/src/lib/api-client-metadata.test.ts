// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { apiClients } from './api-client';

vi.mock('@/stores/auth.store', () => ({ useAuthStore: { getState: () => ({}) } }));
vi.mock('@/lib/toast', () => ({ notify: { error: vi.fn() } }));

const reason = 'Cannot change amount. Update formula doubled first.';

it.each([
  ['customModules', 422, reason, reason],
  ['customModules', 422, 'Invalid internal query', 'Check the required fields'],
  ['customModules', 500, reason, 'temporarily unavailable'],
  ['crm', 422, reason, 'Check the required fields'],
] as const)('limits dependency messages to schema validation on %s (%i, %s)', async (service, status, message, expected) => {
  const request = apiClients[service].delete('/custom-modules/m/fields/f', {
    adapter: async config => {
      throw Object.assign(new Error('Request failed'), {
        config,
        response: { status, headers: {}, data: { statusCode: status, error: 'Unprocessable Entity', message } },
      });
    },
  });
  await expect(request).rejects.toThrow(expected);
});
