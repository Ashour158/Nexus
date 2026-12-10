import { describe, it, expect, vi } from 'vitest';
import {
  AuditTrail,
  AUDIT_TOPIC,
  auditResourceForPath,
  isAuditTrailEnabled,
  isMutatingMethod,
  type AuditTrailEvent,
} from '../audit-trail.js';

function event(overrides: Partial<AuditTrailEvent> = {}): AuditTrailEvent {
  return {
    id: 'e1',
    timestamp: new Date().toISOString(),
    action: 'post /api/v1/contacts',
    resource: 'contacts',
    actorId: 'user-1',
    actorType: 'user',
    tenantId: 'tenant-a',
    ...overrides,
  };
}

describe('AuditTrail', () => {
  it('publishes to the compliance topic with the event intact', async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    const trail = new AuditTrail({ publisher: { publish } });
    trail.record(event({ resourceId: 'c1', correlationId: 'req-1' }));
    await trail.drain();

    expect(publish).toHaveBeenCalledTimes(1);
    const [topic, payload] = publish.mock.calls[0]!;
    expect(topic).toBe(AUDIT_TOPIC);
    expect(topic).toBe('nexus.compliance.audit');
    expect(payload).toMatchObject({ actorId: 'user-1', tenantId: 'tenant-a', resourceId: 'c1' });
    expect(trail.stats().published).toBe(1);
  });

  it('never throws when the publisher fails, and counts the gap', async () => {
    const publish = vi.fn().mockRejectedValue(new Error('kafka down'));
    const trail = new AuditTrail({ publisher: { publish }, logger: { error: () => undefined } });
    expect(() => trail.record(event())).not.toThrow();
    await trail.drain();
    expect(trail.stats()).toMatchObject({ published: 0, failed: 1 });
  });

  it('drops instead of growing without bound when the queue is full', async () => {
    const trail = new AuditTrail({
      publisher: { publish: () => new Promise(() => undefined) },
      maxQueue: 2,
      autoDrain: false,
      logger: { error: () => undefined },
    });
    trail.record(event({ id: 'a' }));
    trail.record(event({ id: 'b' }));
    trail.record(event({ id: 'c' }));
    expect(trail.stats().dropped).toBe(1);
  });

  it('does nothing when disabled', async () => {
    const publish = vi.fn();
    const trail = new AuditTrail({ publisher: { publish }, enabled: false });
    trail.record(event());
    await trail.drain();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('helpers', () => {
  it('classifies mutating methods only', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'delete']) {
      expect(isMutatingMethod(method)).toBe(true);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(isMutatingMethod(method)).toBe(false);
    }
  });

  it('labels the resource from the path, not the raw URL', () => {
    expect(auditResourceForPath('/api/v1/contacts/abc123?x=1')).toBe('contacts');
    expect(auditResourceForPath('/api/v1/deals/abc/notes')).toBe('deals');
    expect(auditResourceForPath('/health')).toBe('health');
  });

  it('is on by default and can be switched off', () => {
    const original = process.env.AUDIT_TRAIL;
    delete process.env.AUDIT_TRAIL;
    expect(isAuditTrailEnabled()).toBe(true);
    process.env.AUDIT_TRAIL = 'off';
    expect(isAuditTrailEnabled()).toBe(false);
    if (original === undefined) delete process.env.AUDIT_TRAIL;
    else process.env.AUDIT_TRAIL = original;
  });
});
