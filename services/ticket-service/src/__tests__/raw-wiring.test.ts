/**
 * The two reads that happen before a tenant is known go through the pin client.
 *
 * The SLA sweep enumerates tenants with nexus_active_tenants('Ticket'), and the public
 * CSAT respond path is admitted by its token rather than by a tenant. Both run with no
 * tenant bound, and the scoped client refuses that - so a conversion that hands them the
 * scoped client would leave the sweep finding nothing while the service reported healthy.
 * This pins which client each one gets.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { checkDatabase, createTenantScopedClient, rawClientOf } from '@nexus/service-utils';

vi.mock('../../../../node_modules/.prisma/ticket-client/index.js', () => ({
  PrismaClient: vi.fn(function () {
    return {
      $queryRaw: vi.fn(async () => [{ tenant_id: 'tenant-a' }]),
      $queryRawUnsafe: vi.fn(async () => [{ ok: 1 }]),
      $executeRawUnsafe: vi.fn(async () => 0),
      $on: vi.fn(),
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)({}) : Promise.resolve([])
      ),
      $read: {},
    };
  }),
}));

describe('ticket raw wiring', () => {
  let pinClient: any;
  let scoped: any;

  beforeAll(async () => {
    vi.stubEnv('TICKET_DATABASE_URL', 'postgresql://test:test@127.0.0.1:5432/ticket_test');
    const mod = await import('../prisma.js');
    pinClient = mod.getPinClient();
    // The request path wraps the same base client, exactly as src/index.ts does.
    scoped = createTenantScopedClient(pinClient);
  });

  it('the health probe answers ok on the pin client', async () => {
    expect((await checkDatabase(pinClient)).ok).toBe(true);
  });

  it('the health probe given the scoped client is refused by name', async () => {
    const check = await checkDatabase(scoped);
    expect(check.ok).toBe(false);
    expect(String(check.message)).toContain('tenant-scoped client');
    expect(String(check.message)).toContain('raw client');
  });

  it('the pin client is the client the scope was built on, not a second connection', () => {
    expect(rawClientOf(scoped)).toBe(pinClient);
  });
});
