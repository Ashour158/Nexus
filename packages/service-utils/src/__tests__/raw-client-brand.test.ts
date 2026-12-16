/**
 * The raw-client brand, and the two sinks that must run with no tenant bound.
 *
 * A conversion replaces a service's client with the tenant-scoped one, and the health
 * probe and a sweep's nexus_active_tenants() call sit a few lines below it in the same
 * file. Handed the scoped client, both fail quietly: the probe answers 503 and the
 * sweep's tick catches the throw, warns, and finds nothing while the service reports
 * healthy. These tests pin the two ways that mistake is now caught — the compiler where
 * the scoped type survives, and a named refusal where a service casts it away.
 */
import { describe, it, expect } from 'vitest';
import { createTenantScopedClient, isTenantScopedClient, rawClientOf } from '../tenant-scope.js';
import { checkDatabase } from '../health.js';
import { activeTenants } from '../prisma-tenant.js';

/**
 * The fake's $queryRaw reads `this`, on purpose. Prisma's own $queryRaw does
 * (`this._createPrismaPromise`), so a version of activeTenants that detaches the method
 * from the client passes a fake whose method is a closure and crash-loops the real
 * service - which is exactly what happened on the 98f548e1 cold start. Any fake here has
 * to be able to fail for that.
 */
function fakeRawPrisma() {
  const client = {
    $queryRaw: async function (this: unknown) {
      if (this !== client) throw new TypeError("Cannot read properties of undefined (reading '_createPrismaPromise')");
      return [{ tenant_id: 'tenant-a' }];
    },
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async () => [{ ok: true }],
    $transaction: async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)(client) : Promise.resolve([]),
  };
  return client;
}

describe('tenant-scoped client brand', () => {
  it('is the scoped client and not the raw one, and rawClientOf gets back to the raw one', () => {
    const raw = fakeRawPrisma();
    const scoped = createTenantScopedClient(raw);

    expect(isTenantScopedClient(scoped)).toBe(true);
    expect(isTenantScopedClient(raw)).toBe(false);
    expect(isTenantScopedClient(rawClientOf(scoped))).toBe(false);
    expect(rawClientOf(scoped)).toBe(raw);
  });

  it('hands the health probe the raw client and the probe passes', async () => {
    const raw = fakeRawPrisma();
    const check = await checkDatabase(raw);
    expect(check.ok).toBe(true);
  });

  it('refuses the scoped client in the health probe by name, instead of a 503 that reads like a database fault', async () => {
    const scoped = createTenantScopedClient(fakeRawPrisma());
    // The cast is what a service's own prisma.ts does (`as unknown as PrismaClient`), and
    // it is why the runtime refusal exists as well as the type.
    const check = await checkDatabase(scoped as never);
    expect(check.ok).toBe(false);
    expect(String(check.message)).toContain('tenant-scoped client');
    expect(String(check.message)).toContain('raw client');
  });

  it('refuses the scoped client in activeTenants by name, instead of a sweep that finds nothing', async () => {
    const scoped = createTenantScopedClient(fakeRawPrisma());
    await expect(activeTenants(scoped as never, 'Activity')).rejects.toThrow(/tenant-scoped client/);
  });

  it('reads the tenant ids through the raw client', async () => {
    const raw = fakeRawPrisma();
    await expect(activeTenants(raw, 'Activity')).resolves.toEqual(['tenant-a']);
  });

  it('will not compile with the scoped client in either sink', () => {
    const scoped = createTenantScopedClient(fakeRawPrisma());
    const raw = fakeRawPrisma();

    // @ts-expect-error the health probe takes an UnscopedClient; the scoped client is not one.
    void (() => checkDatabase(scoped));
    // @ts-expect-error nexus_active_tenants takes an UnscopedClient for the same reason.
    void (() => activeTenants(scoped, 'Activity'));
    // @ts-expect-error a scoped client is not something to wrap again: one wrap, one transaction.
    void (() => createTenantScopedClient(scoped));

    expect(typeof raw).toBe('object');
  });
});
