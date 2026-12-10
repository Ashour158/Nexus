/**
 * Binding guard for the quote-expiry poller: it must expire a due quote while
 * running with NO tenant in scope, and it must never throw out of a tick.
 *
 * Why this exists, and why the existing poller test is not it. The poller is
 * started with the tenant-extended client (createQuotesPrisma), and it runs on a
 * timer with no request context, so the tenant AsyncLocalStorage is empty and
 * createTenantPrismaExtension fails closed with TenantContextError before any
 * SQL is sent. The tick-level catch swallows that and returns 0. So on every
 * database with enforcement on, the poller has never expired a quote and said so
 * only in a console warning.
 *
 * quote-expiry.poller.test.ts cannot see that: it hand-rolls `{ quote: { findMany:
 * vi.fn(), updateMany: vi.fn() } }`, which mocks the exact layer where the defect
 * lives. A green suite there is evidence for the arithmetic and nothing else.
 *
 * So this test uses the real extended client against a real database with the
 * policies installed, and asserts three things:
 *
 *   1. the rig can see the defect at all: an unbound extended read throws
 *      TenantContextError, which is the condition that made the poller inert;
 *   2. runOnce() with no tenant in scope returns 1 and the due quote is EXPIRED
 *      when read back as the owner - so the tick bound a tenant and wrote;
 *   3. a second pass returns 0, because the claim only flips an in-flight row.
 *
 * On the unfixed poller (1) still passes and (2) fails with 0, which is the point.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/quotes-client/index.js';
import { createTenantPrismaExtension } from '@nexus/service-utils/prisma-tenant';
import { getTenantId as getSharedTenantId } from '@nexus/service-utils/request-context';
import { tenantAls } from '../prisma.js';
import { startQuoteExpiryPoller, type QuoteExpiryPoller } from '../lib/quote-expiry.poller.js';

const OWNER_URL = process.env.QUOTES_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.QUOTES_TEST_ISOLATION_APP_DATABASE_URL ?? '';

const TENANT = 'quote-expiry-binding-a';

function describeWithDb(name: string, enabled: unknown, fn: () => void): void {
  if (enabled) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[quote-expiry-binding] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('quote-expiry poller binding', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appBase: PrismaClient;
  let extended: any;
  let poller: QuoteExpiryPoller;

  beforeAll(() => {
    // No brokers here: emission is fail-open, and an unreachable address makes it
    // fail fast instead of holding the tick open.
    process.env.KAFKA_BROKERS = process.env.KAFKA_BROKERS ?? '127.0.0.1:1';
    process.env.LOG_LEVEL = 'silent';

    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appBase = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    // The production shape: the app-role client wrapped in the tenant extension,
    // no skipModels and no failClosed override.
    extended = (appBase as any).$extends(
      createTenantPrismaExtension(appBase as any, {
        getTenantId: () => tenantAls.getStore()?.tenantId ?? getSharedTenantId(),
      })
    );

    poller = startQuoteExpiryPoller(extended, { intervalMs: 60 * 60 * 1000 });
  });

  afterAll(async () => {
    poller.stop();
    await clearSeed();
    await owner.$disconnect();
    await appBase.$disconnect();
  });

  async function clearSeed(): Promise<void> {
    await owner.quote.deleteMany({ where: { tenantId: TENANT } });
  }

  /** One quote that is due to expire, written by the owner: the shape of live data. */
  async function seedDue(): Promise<string> {
    const row = await owner.quote.create({
      data: {
        tenantId: TENANT,
        dealId: 'deal-binding-1',
        ownerId: 'owner-binding-1',
        quoteNumber: `Q-BIND-${Date.now()}`,
        name: 'due to expire',
        status: 'SENT',
        validUntil: new Date(Date.now() - 60 * 60 * 1000),
        updatedAt: new Date(),
      },
      select: { id: true },
    });
    return row.id;
  }

  beforeEach(clearSeed);

  it('the rig can see the defect: an unbound extended read throws TenantContextError', async () => {
    await seedDue();
    let thrown: unknown = null;
    try {
      await extended.quote.findMany({ where: { tenantId: TENANT } });
    } catch (err) {
      thrown = err;
    }
    expect(
      (thrown as Error | null)?.message ?? '',
      'an unbound extended read must fail closed; if it does not, this rig cannot see the condition ' +
        'that made the poller inert and the next assertion proves nothing'
    ).toMatch(/Tenant context required/i);
  });

  it('expires a due quote with no tenant in scope, and does not throw', async () => {
    const id = await seedDue();
    expect(tenantAls.getStore(), 'the test must run with no tenant in scope').toBeUndefined();

    const expired = await poller.runOnce();

    expect(
      expired,
      'the poller expired 0 quotes: it never bound a tenant, so the extension threw inside the tick and ' +
        'the catch reported a clean run'
    ).toBe(1);

    const row = await owner.quote.findUnique({
      where: { id },
      select: { status: true, expiredAt: true },
    });
    expect(row?.status, 'the poller counted a quote it never wrote').toBe('EXPIRED');
    expect(row?.expiredAt).toBeTruthy();
  });

  it('is idempotent: a second pass over the same row expires nothing', async () => {
    await seedDue();
    const first = await poller.runOnce();
    const second = await poller.runOnce();
    expect(first).toBe(1);
    expect(second, 'the poller re-expired a row it had already claimed').toBe(0);
  });
});
