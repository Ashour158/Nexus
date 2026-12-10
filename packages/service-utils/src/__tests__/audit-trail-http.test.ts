import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createService } from '../server.js';
import { auditEventsTotal, type AuditPublisher } from '../audit-trail.js';

/**
 * The audit hook end to end: a real Fastify service, a real listening socket,
 * real POSTs, and a publisher that hangs.
 *
 * This is the assertion the original defect needed and the class-level tests
 * could not make, because it is the wiring in createService - onResponse ->
 * record() -> drain, and close() -> the shutdown flush - that has to hold, not
 * just the queue underneath it. The stub publisher is why createService takes
 * an `auditPublisher`; no broker and no Kafka client are involved.
 */

const DEADLINE_MS = 300;
const PROBE_PREFIX = '/api/v1/audit-probe';

let app: Awaited<ReturnType<typeof createService>>;
let url = '';
let previousTimeout: string | undefined;

/** Publishes that were attempted, in order, with a gate the test releases by hand. */
const attempts: Array<{ event: Record<string, unknown>; release?: () => void }> = [];

const publisher: AuditPublisher = {
  publish(_topic, event) {
    const attempt: { event: Record<string, unknown>; release?: () => void } = { event };
    attempts.push(attempt);
    if (attempts.length === 1) {
      // The hung publish: never settles, so only the deadline can end it.
      return new Promise<void>(() => undefined);
    }
    if (attempts.length === 2) {
      return Promise.resolve();
    }
    // The in-flight one: pending until the test releases it, which it does only
    // after proving close() is still waiting.
    return new Promise<void>((resolve) => {
      attempt.release = resolve;
    });
  },
};

async function counterOf(outcome: string): Promise<number> {
  const snapshot = await auditEventsTotal.get();
  return snapshot.values.find((v) => v.labels.outcome === outcome)?.value ?? 0;
}

async function post(): Promise<number> {
  const response = await fetch(`${url}${PROBE_PREFIX}/contacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'probe' }),
  });
  return response.status;
}

beforeAll(async () => {
  previousTimeout = process.env.AUDIT_PUBLISH_TIMEOUT_MS;
  process.env.AUDIT_PUBLISH_TIMEOUT_MS = String(DEADLINE_MS);
  app = await createService({
    name: 'audit-probe-service',
    port: 0,
    jwtSecret: 'x'.repeat(40),
    corsOrigins: ['http://localhost:3000'],
    publicPrefixes: [PROBE_PREFIX],
    auditPublisher: publisher,
  });
  app.post(`${PROBE_PREFIX}/contacts`, async () => ({ ok: true }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no listening address');
  url = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  if (previousTimeout === undefined) delete process.env.AUDIT_PUBLISH_TIMEOUT_MS;
  else process.env.AUDIT_PUBLISH_TIMEOUT_MS = previousTimeout;
});

describe('audit hook over HTTP', () => {
  it('publishes the next event after a hung publish, and close() waits for the one in flight', async () => {
    const publishedBefore = await counterOf('published');
    const timedOutBefore = await counterOf('timed_out');

    // 1: the publish that never settles. 2: the one that must still go out.
    // 3: in flight when close() is called.
    expect(await post()).toBe(200);
    expect(await post()).toBe(200);
    expect(await post()).toBe(200);

    const closed = app.close();
    let settled = false;
    void closed.then(() => {
      settled = true;
    });

    // A hook that close() does not await would resolve here with the third
    // event still in flight and unaccounted.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);

    // Wait for the third publish to start (it only begins once the first one's
    // deadline has fired and the drain moved on), then let it finish.
    const started = Date.now();
    while (attempts.length < 3) {
      if (Date.now() - started > DEADLINE_MS * 4) throw new Error('third publish never started');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    attempts[2]!.release?.();

    await closed;

    // Three mutating requests, three audit events, every one accounted for: the
    // hung one timed out, the next published, the in-flight one completed.
    expect(attempts).toHaveLength(3);
    expect((await counterOf('published')) - publishedBefore).toBe(2);
    expect((await counterOf('timed_out')) - timedOutBefore).toBe(1);
    expect(attempts.map((a) => (a.event.metadata as { service?: string }).service)).toEqual([
      'audit-probe-service',
      'audit-probe-service',
      'audit-probe-service',
    ]);
  }, 60_000);
});
