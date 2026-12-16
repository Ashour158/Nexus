import { describe, expect, it, vi } from 'vitest';
import { createFieldCrypto, signWebhookBody } from '../lib/crypto.js';
import { createWebhooksService } from '../services/webhooks.service.js';

// The delivery path runs an SSRF/private-IP guard that resolves the target
// host via DNS. Stub it to a public address so the unit test is deterministic
// (the reserved `example.test` TLD does not resolve) and exercises delivery.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue({ address: '93.184.216.34', family: 4 }),
}));

describe('integration webhooks', () => {
  it('signWebhookBody produces stable HMAC hex', () => {
    const sig = signWebhookBody('secret', '{"a":1}');
    expect(sig).toMatch(/^[a-f0-9]{64}$/);
  });

  it('createFieldCrypto round-trips secrets', () => {
    const c = createFieldCrypto('12345678901234567890123456789012');
    const enc = c.encrypt('hello-webhook');
    expect(c.decrypt(enc)).toBe('hello-webhook');
  });

  it('processDeliveryQueue delivers with expected signature header', async () => {
    const key = '12345678901234567890123456789012';
    const crypto = createFieldCrypto(key);
    const plainSecret = 'a'.repeat(64);
    const enc = crypto.encrypt(plainSecret);

    const row = {
      id: 'd1',
      attemptCount: 1, // claimed: the claim increments the attempt counter
      eventType: 'deal.created',
      payload: { x: 1 },
      idempotencyKey: 'sub_1:evt_1',
      subscription: {
        targetUrl: 'https://example.test/hook',
        secret: enc,
        isActive: true,
      },
    };

    const raw = {
      webhookDelivery: {
        findMany: vi.fn().mockResolvedValue([{ id: 'd1' }]),
        // Atomic claim: this worker took the row.
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue(row),
        update: vi.fn().mockResolvedValue({}),
      },
    };

    const prisma = {} as never;
    const webhooks = createWebhooksService({ prisma, raw: raw as never, crypto });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue('ok'),
    });
    vi.stubGlobal('fetch', fetchMock);

    await webhooks.processDeliveryQueue(5);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    const body = (init as { body: string }).body;
    const sigHeader = (init as { headers: Record<string, string> }).headers['X-Nexus-Signature'];
    expect(sigHeader).toBe(`sha256=${signWebhookBody(plainSecret, body)}`);
    vi.unstubAllGlobals();
  });

  it('reads the due queue through the scoped client when a tenant is bound, and the raw one when not', async () => {
    // The ruling this encodes: bound work goes through the client that issues
    // `SET LOCAL app.current_tenant_id`, unbound work through the client that can see
    // across tenants. Nothing else asserts it - the other tests hand one fake to both
    // clients, so the choice is invisible to them - and it is the difference between a
    // drain that reports zero having examined nothing and one that reads its own rows.
    const crypto = createFieldCrypto('12345678901234567890123456789012');
    const fake = () => ({
      webhookDelivery: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
        findUnique: vi.fn(),
        findFirst: vi.fn(),
      },
      webhookSubscription: { findUnique: vi.fn(), findFirst: vi.fn() },
    });
    const scoped = fake();
    const raw = fake();
    const webhooks = createWebhooksService({ prisma: scoped as never, raw: raw as never, crypto });

    await webhooks.processDeliveryQueue(5, 'tenant_1');
    expect(scoped.webhookDelivery.findMany).toHaveBeenCalledTimes(1);
    expect(raw.webhookDelivery.findMany).not.toHaveBeenCalled();

    scoped.webhookDelivery.findMany.mockClear();
    await webhooks.processDeliveryQueue(5);
    expect(raw.webhookDelivery.findMany).toHaveBeenCalledTimes(1);
    expect(scoped.webhookDelivery.findMany).not.toHaveBeenCalled();
  });
});
