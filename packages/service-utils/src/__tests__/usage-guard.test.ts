import { describe, expect, it, vi } from 'vitest';
import { EntitlementGuard, usageMetrics } from '../entitlement.js';

const granted = { allowed: true, used: 1, limit: 2, warning: false, replay: false };

describe('entitlement guard', () => {
  it.each(usageMetrics)('keeps identifiers out of the %s ledger and retries with the same key', async metric => {
    const invoke = vi.fn().mockResolvedValue(granted);
    const guard = new EntitlementGuard(invoke);
    await guard.check('workspace', metric, 'private customer');
    await guard.check('workspace', metric, 'private customer');
    expect(invoke.mock.calls[0]).toEqual(invoke.mock.calls[1]);
    expect(invoke.mock.calls[0]).toEqual(['workspace', { key: expect.stringMatching(/^[a-f0-9]{64}$/), metric, operation: 'reserve' }]);
  });
  it('fails closed before starting work on denial or service outage', async () => {
    const work = vi.fn();
    const invoke = vi.fn().mockResolvedValueOnce({ ...granted, allowed: false }).mockRejectedValueOnce(new Error());
    const guard = new EntitlementGuard(invoke);
    await expect(guard.allocate('org', 'custom_modules', 'name', work)).rejects.toMatchObject({ statusCode: 403 });
    await expect(guard.allocate('org', 'custom_modules', 'name', work)).rejects.toMatchObject({ statusCode: 503 });
    expect(work).not.toHaveBeenCalled();
  });
  it('returns a new slot after failed persistence and preserves a replayed reservation', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(granted).mockResolvedValueOnce(granted).mockResolvedValueOnce({ ...granted, replay: true });
    const work = vi.fn().mockRejectedValue(new Error('persist'));
    const guard = new EntitlementGuard(invoke);
    for (let i = 0; i < 2; i++) await expect(guard.allocate('org', 'sandboxes', 'name', work)).rejects.toThrow('persist');
    expect(invoke.mock.calls.map(args => args[1].operation)).toEqual(['reserve', 'release', 'reserve']);
  });
});
