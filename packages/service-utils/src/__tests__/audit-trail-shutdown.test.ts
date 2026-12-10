import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import {
  AuditTrail,
  auditEventsTotal,
  registerAuditTrailShutdown,
  type AuditTrailEvent,
} from '../audit-trail.js';

function event(id: string): AuditTrailEvent {
  return {
    id,
    timestamp: new Date().toISOString(),
    action: 'post /api/v1/contacts',
    resource: 'contacts',
    actorId: 'user-1',
    actorType: 'user',
    tenantId: 'tenant-a',
  };
}

interface Logged {
  detail: Record<string, unknown>;
  message: string;
}

function collectingLogger(): { logger: { error: (obj: unknown, msg?: string) => void }; logs: Logged[] } {
  const logs: Logged[] = [];
  return {
    logs,
    logger: {
      error: (obj: unknown, msg?: string) => {
        logs.push({ detail: (obj ?? {}) as Record<string, unknown>, message: msg ?? '' });
      },
    },
  };
}

const hungPublisher = () => ({ publish: () => new Promise<void>(() => undefined) });

describe('AuditTrail shutdown', () => {
  it('publishes everything still queued before close() resolves', async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    const trail = new AuditTrail({ publisher: { publish }, autoDrain: false });

    trail.record(event('a'));
    trail.record(event('b'));
    expect(trail.stats().queued).toBe(2);

    await trail.close();

    expect(publish).toHaveBeenCalledTimes(2);
    expect(trail.stats()).toMatchObject({ published: 2, failed: 0, queued: 0 });
  });

  it('app.close() waits for the flush while the publisher hangs, and counts and logs what it lost', async () => {
    const app = Fastify();
    const { logger, logs } = collectingLogger();
    const trail = new AuditTrail({
      publisher: hungPublisher(),
      publishTimeoutMs: 50,
      autoDrain: false,
      logger,
    });
    registerAuditTrailShutdown(app, trail);
    await app.ready();

    trail.record(event('a'));
    trail.record(event('b'));

    const started = Date.now();
    await app.close();
    const elapsed = Date.now() - started;

    // Two events, one 50ms deadline each. A hook that close() did not await
    // would return here in ~0ms with both events still queued, so this is the
    // assertion that the flush is not cut off by the process exiting.
    expect(elapsed).toBeGreaterThanOrEqual(80);
    // Nothing may be left unaccounted: both events are counted as failed and
    // timed out, and the queue is empty rather than abandoned.
    expect(trail.stats()).toMatchObject({
      queued: 0,
      published: 0,
      failed: 2,
      timedOut: 2,
    });
    const shutdown = logs.find((entry) => /shutdown flush/.test(entry.message));
    expect(shutdown).toBeDefined();
    expect(shutdown!.detail).toMatchObject({ published: 0, lost: 2 });
  });

  it('counts and logs an event that arrives after the flush as dropped', async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    const { logger, logs } = collectingLogger();
    const trail = new AuditTrail({ publisher: { publish }, logger });

    const droppedOf = async (): Promise<number> => {
      const snapshot = await auditEventsTotal.get();
      return snapshot.values.find((v) => v.labels.outcome === 'dropped')?.value ?? 0;
    };

    trail.record(event('a'));
    await trail.close();
    const before = await droppedOf();

    trail.record(event('b'));

    expect(publish).toHaveBeenCalledTimes(1);
    expect(trail.stats()).toMatchObject({ published: 1, dropped: 1 });
    expect((await droppedOf()) - before).toBe(1);
    const dropped = logs.find((entry) => /closed; dropping event/.test(entry.message));
    expect(dropped).toBeDefined();
    expect(dropped!.detail).toMatchObject({ dropped: 1 });
  });
});
