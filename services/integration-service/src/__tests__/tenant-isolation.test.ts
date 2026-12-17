/**
 * The cross-database drain: two tenants, one queue, and each tenant's rows read back
 * inside its own scope.
 *
 * This is the proof `scripts/proofs/integration-webhooks.ts` used to make by hand, run
 * where it actually runs: as a line in the tenant-suites matrix, against a database
 * created from this service's own migrations and given its policies at the posture
 * production launches at, connecting as the role those policies are bound to.
 *
 * The first case is the negative control, and it is the reason the drain takes a client
 * argument at all: with no tenant bound, the app role sees an empty queue and reports
 * zero deliveries having examined none. The second case shows the bound drain reaching
 * its own tenant's row and only that row. The third reads both tenants back.
 *
 * Skips itself, loudly, when the two URLs are absent. The matrix job supplies them and
 * fails on any skip, so a skip there is a wiring fault rather than a quiet green.
 */
import { randomUUID } from 'node:crypto';
import { oauthIssuer, challenge } from '../api-tokens/oauth.js';
import { createPrismaApiTokenStore } from '../api-tokens/store.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/integration-client/index.js';
import { createFieldCrypto, signWebhookBody } from '../lib/crypto.js';
import { createWebhooksService } from '../services/webhooks.service.js';

// The delivery path resolves the target host through an SSRF/private-IP guard, and
// `example.test` does not resolve. Same stub as the unit suite, so a delivery that
// fails here fails for the drain's reason and not DNS's.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue({ address: '93.184.216.34', family: 4 }),
}));

// The owner connection is this service's OWN database, which the tenant-suites matrix
// creates and migrates per service (it exports NEXUS_TEST_INTEGRATION_DATABASE_URL).
// Not the shared isolation database the Tests job supplies: that one has no
// integration-service schema in it, and pointing this suite at it fails on
// "The table public.WebhookSubscription does not exist" - which is exactly the skip
// this suite exists to stop being mistaken for a pass.
const OWNER_URL = process.env.NEXUS_TEST_INTEGRATION_OWNER_DATABASE_URL ?? process.env.NEXUS_TEST_INTEGRATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_INTEGRATION_APP_DATABASE_URL ?? process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';
const KEY = '12345678901234567890123456789012';
const SECRET_A = 'a'.repeat(64);
const SECRET_B = 'b'.repeat(64);

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[tenant-isolation] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('webhook drain under RLS', OWNER_URL && APP_URL, () => {
  const crypto = createFieldCrypto(KEY);
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let webhooks: ReturnType<typeof createWebhooksService>;

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    // Seeded as the owner: two tenants, one subscription each, one due delivery each.
    for (const [tenantId, subId, delId, secret, eventId] of [
      ['tenant-a', 'sub-a', 'del-a', SECRET_A, 'evt-a'],
      ['tenant-b', 'sub-b', 'del-b', SECRET_B, 'evt-b'],
    ] as const) {
      await owner.webhookSubscription.create({
        data: {
          id: subId,
          tenantId,
          name: `hook ${tenantId}`,
          targetUrl: 'https://example.test/hook',
          secret: crypto.encrypt(secret),
          events: ['deal.created'],
          isActive: true,
        },
      });
      await owner.webhookDelivery.create({
        data: {
          id: delId,
          subscriptionId: subId,
          tenantId,
          eventType: 'deal.created',
          payload: { tenantId },
          idempotencyKey: `${subId}:${eventId}`,
          status: 'PENDING',
        },
      });
    }

    // The same wiring src/index.ts uses: the request path through the scoped client,
    // the unscoped one for work that runs before a tenant is known.
    webhooks = createWebhooksService({
      prisma: createTenantScopedClient(appClient as never) as never,
      raw: appClient as never,
      crypto,
    });
  });

  afterAll(async () => {
    await owner?.webhookDelivery.deleteMany({ where: { tenantId: { in: ['tenant-a', 'tenant-b'] } } });
    await owner?.webhookSubscription.deleteMany({ where: { tenantId: { in: ['tenant-a', 'tenant-b'] } } });
    await owner?.$disconnect();
    await appClient?.$disconnect();
  });

  it('redeems one concurrent PKCE grant under nexus_app and revokes on replay or client removal', async () => {
    const scoped = createTenantScopedClient(appClient);
    const issuer = oauthIssuer(scoped, appClient);
    const store = createPrismaApiTokenStore(scoped as never, appClient);
    const tenantId = randomUUID();
    const actor = { sub: 'admin', tenantId };
    const redirect = 'https://example.test/callback';
    try {
      const { client_id, client_secret } = await runInTenantScope(actor, () => issuer.create(actor, {
        name: 'Warehouse', scopes: ['reports:read'], grant_types: ['authorization_code','client_credentials'],
        redirect_uris: [redirect],
      }));
      expect(await runInTenantScope({ tenantId: 'other' }, () =>
        scoped.publicOAuthClient.findFirst({ where: { id: client_id } }))).toBeNull();
      expect(await issuer.issue(client_id, 'wrong', { grant_type: 'client_credentials' })).toEqual({ error: 'invalid_client' });
      const machine = await issuer.issue(client_id, client_secret, { grant_type: 'client_credentials' });
      if (!('access_token' in machine)) throw new Error('Expected client credentials token');
      expect(await store.findByToken(machine.access_token!)).toMatchObject({ tenantId, scopes: ['reports:read'], revokedAt: null });
      const verifier = 'x'.repeat(50);
      const result = await runInTenantScope(actor, () => issuer.authorize(actor, {
        client_id, response_type: 'code', redirect_uri: redirect, scope: 'reports:read', state: 's',
        code_challenge: challenge(verifier), code_challenge_method: 'S256',
      }, true));
      const code = new URL(result.redirect!).searchParams.get('code')!;
      const exchange = { grant_type: 'authorization_code' as const, code, redirect_uri: redirect, code_verifier: verifier };
      expect(await issuer.issue(client_id, client_secret, { ...exchange, code_verifier: 'y'.repeat(50) })).toEqual({ error: 'invalid_grant' });
      const outcomes = await Promise.all([issuer.issue(client_id, client_secret, exchange), issuer.issue(client_id, client_secret, exchange)]);
      expect(outcomes.filter(o => 'access_token' in o)).toHaveLength(1);
      expect(outcomes).toContainEqual({ error: 'invalid_grant' });
      const issued = outcomes.find(o => 'access_token' in o);
      if (!issued || !('access_token' in issued)) throw new Error('Expected one code exchange');
      expect((await store.findByToken(issued.access_token!))?.revokedAt).toBeInstanceOf(Date);
      await runInTenantScope(actor, () => issuer.revoke(tenantId, client_id));
      expect((await store.findByToken(machine.access_token!))?.revokedAt).toBeInstanceOf(Date);
      expect(await issuer.issue(client_id, client_secret, { grant_type: 'client_credentials' })).toEqual({ error: 'invalid_client' });
    } finally {
      await runInTenantScope(actor, () => scoped.$transaction(async tx => {
        await tx.apiToken.deleteMany({ where: { tenantId } });
        await tx.publicAuthorizationCode.deleteMany({ where: { tenantId } });
        await tx.publicOAuthClient.deleteMany({ where: { tenantId } });
      }));
    }
  });

  it('finds nothing when no tenant is bound, which is what a cross-tenant read must not do silently', async () => {
    const posts: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      posts.push(url);
      return { ok: true, status: 200, text: async () => 'ok' } as never;
    });

    // The app role, unbound. Under the policies this matches no row at all.
    const delivered = await webhooks.processDeliveryQueue(10);

    vi.unstubAllGlobals();
    expect(delivered).toBe(0);
    expect(posts).toHaveLength(0);
  });

  it("delivers the bound tenant's delivery and leaves the other tenant's alone", async () => {
    const posts: Array<{ url: string; body: string; signature: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { body: string; headers: Record<string, string> }) => {
      posts.push({ url, body: init.body, signature: init.headers['X-Nexus-Signature'] });
      return { ok: true, status: 200, text: async () => 'ok' } as never;
    });

    const delivered = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
      webhooks.processDeliveryQueue(10, 'tenant-a')
    );

    vi.unstubAllGlobals();
    expect(delivered).toBe(1);
    expect(posts).toHaveLength(1);
    // The signature is the tenant's own secret: the row that went out is tenant-a's.
    expect(posts[0]?.signature).toBe(`sha256=${signWebhookBody(SECRET_A, posts[0]!.body)}`);
  });

  it('reads each tenant back inside its own scope, and the owner sees both', async () => {
    const read = async (tenantId: string) =>
      runInTenantScope({ tenantId }, () =>
        (createTenantScopedClient(appClient as never) as never as PrismaClient).webhookDelivery.findMany({
          select: { id: true, tenantId: true, status: true },
        })
      );

    const a = await read('tenant-a');
    const b = await read('tenant-b');

    expect(a.map((row) => row.id)).toEqual(['del-a']);
    expect(a.every((row) => row.tenantId === 'tenant-a')).toBe(true);
    expect(b.map((row) => row.id)).toEqual(['del-b']);
    expect(b.every((row) => row.tenantId === 'tenant-b')).toBe(true);
    // The drain that ran above reached tenant-a's row and not tenant-b's.
    expect(a[0]?.status).toBe('DELIVERED');
    expect(b[0]?.status).toBe('PENDING');

    const both = await owner.webhookDelivery.findMany({
      where: { tenantId: { in: ['tenant-a', 'tenant-b'] } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(both.map((row) => row.id)).toEqual(['del-a', 'del-b']);
  });

  it('enqueues a sync failure once for its own tenant under nexus_app', async () => {
    await owner.webhookSubscription.updateMany({
      where: { id: { in: ['sub-a', 'sub-b'] } }, data: { events: ['integration.sync.failed'] },
    });
    const enqueue = () => runInTenantScope({ tenantId: 'tenant-a' }, () =>
      webhooks.enqueueFromDomainEvent({
        eventId: 'evt-sync', type: 'integration.sync.failed', tenantId: 'tenant-a',
        version: 1, timestamp: new Date().toISOString(), source: 'integration-service',
        payload: { jobId: 'job', tenantId: 'tenant-a', error: 'CONNECTOR_NOT_IMPLEMENTED' },
      })
    );
    await enqueue();
    await enqueue();
    const rows = await owner.webhookDelivery.findMany({
      where: { eventType: 'integration.sync.failed' }, select: { tenantId: true, subscriptionId: true },
    });
    expect(rows).toEqual([{ tenantId: 'tenant-a', subscriptionId: 'sub-a' }]);
  });
});
