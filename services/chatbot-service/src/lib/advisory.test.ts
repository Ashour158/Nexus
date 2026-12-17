import { describe, it, expect, vi } from 'vitest';
import { policySchema, eligibleReviewer, checkBounds } from './advisory.js';

describe('bounded advisory decisions', () => {
  const policy = { autonomyLevel: 'AUTO_BOUNDED', currency: 'EGP', allowedActions: ['QUOTE_DRAFT_CREATE'], reviewerId: 'reviewer', maxAutoAmount: '123.45' };
  it('rejects missing or implicit permissions and limits', () => {
    expect(policySchema.safeParse(policy).success).toBe(true);
    for (const invalid of [{ currency: null }, { reviewerId: null }, { allowedActions: [] },
      { maxAutoAmount: null }, { maxAutoAmount: '-1' }, { autonomyLevel: 'AUTONOMOUS' }]) {
      expect(policySchema.safeParse({ ...policy, ...invalid }).success).toBe(false);
    }
  });
  it('keeps exact limits advisory and escalates ambiguity', () => {
    const test = (n: unknown, action = 'QUOTE_DRAFT_CREATE', currency = 'EGP') => checkBounds(policy, action, currency, n);
    expect(test('123.45')).toContain('must still decide');
    for (const result of [test(undefined), test('123.46'), test('-1'), test('1','DELETE'), test(1, undefined, 'USD')]) {
      expect(result).toContain('Manual review required');
    }
  });
  it('requires a live, eligible reviewer within this tenant', async () => {
    vi.stubEnv('AUTH_SERVICE_URL', 'https://auth.invalid');
    const data = { tenantId: 'a', id: 'reviewer', isActive: true, userRoles: [{ role: { permissions: ['settings:update'] } }] };
    vi.stubGlobal('fetch', async () => Response.json({ data }));
    try {
      expect(await eligibleReviewer('a', 'reviewer', 'Bearer test')).toBe(true);
      expect(await eligibleReviewer('b', 'reviewer', 'Bearer test')).toBe(false);
      data.isActive = false;
      expect(await eligibleReviewer('a', 'reviewer', 'Bearer test')).toBe(false);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
});
