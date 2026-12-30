import { describe, expect, it, vi } from 'vitest';
import { AuditTrail, type AuditTrailEvent } from '../audit-trail.js';

const event: AuditTrailEvent = {
  id: 'event', timestamp: '2026-12-16T00:00:00Z', action: 'post /orders',
  resource: 'orders', actorId: 'seller', actorType: 'user', tenantId: 'workspace',
};

describe('audit failure accounting', () => {
  it('reports loss if neither destination can accept the event', async () => {
    const save = vi.fn().mockRejectedValue(new Error('store offline'));
    const trail = new AuditTrail({
      autoDrain: false, recovery: { save, claim: async () => null },
      publisher: { publish: async () => { throw new Error('broker offline'); } },
    });
    trail.record(event);
    await trail.close();
    expect(save).toHaveBeenCalledWith(event);
    expect(trail.stats()).toMatchObject({ published: 0, failed: 1, queued: 0 });
  });

  it('retains an unacknowledged claim on failure and stops after shutdown', async () => {
    const acknowledge = vi.fn();
    const claim = vi.fn().mockResolvedValue({ event, acknowledge });
    const trail = new AuditTrail({
      autoDrain: false, recovery: { save: vi.fn(), claim },
      publisher: { publish: async () => { throw new Error('broker offline'); } },
    });
    await Promise.all([trail.replay(), trail.replay()]);
    await trail.close();
    await trail.replay();
    expect(claim).toHaveBeenCalledOnce();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(trail.stats().published).toBe(0);
  });
});
