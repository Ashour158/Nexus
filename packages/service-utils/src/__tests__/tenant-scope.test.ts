/**
 * Unit tests for the tenant scope: the wiring, without a database.
 *
 * The database behaviour (a policy matching nothing without the setting) is
 * proven in tests/tenant-isolation/isolation.test.ts against a real Postgres.
 * What is proven here is the part a real database cannot show: that every model
 * and raw operation is routed through a transaction that sets the tenant first,
 * and that a query with no tenant in scope is refused instead of run.
 */

import { describe, expect, it } from 'vitest';
import { runWithTenant } from '../request-context.js';
import {
  createTenantScopedClient,
  currentTenantScope,
  enterTenantScope,
  runInTenantScope,
  withPinnedSetting,
} from '../tenant-scope.js';

interface Recorded {
  statements: string[];
  delegateCalls: string[];
  transactions: number;
}

/**
 * A Prisma-shaped double: `$transaction(fn)` hands `fn` a client whose delegate
 * and raw methods record what they were called with.
 */
function fakePrisma(recorded: Recorded) {
  const tx = {
    $executeRawUnsafe: async (sql: string) => {
      recorded.statements.push(sql);
      return 1;
    },
    $queryRawUnsafe: async (sql: string, ...values: unknown[]) => {
      recorded.statements.push(`raw:${sql}`);
      return [{ ok: true, values }];
    },
    probe: {
      findMany: async (args: unknown) => {
        recorded.delegateCalls.push(`probe.findMany:${JSON.stringify(args)}`);
        return [{ id: 'row-1' }];
      },
      create: async (args: unknown) => {
        recorded.delegateCalls.push(`probe.create:${JSON.stringify(args)}`);
        return { id: 'row-2' };
      },
    },
  };
  return {
    $transaction: async (fn: (client: unknown) => Promise<unknown>) => {
      recorded.transactions += 1;
      return fn(tx);
    },
    probe: {
      findMany: async () => {
        recorded.delegateCalls.push('probe.findMany:UNSCOPED');
        return [{ id: 'unscoped' }];
      },
      create: async () => {
        recorded.delegateCalls.push('probe.create:UNSCOPED');
        return { id: 'unscoped' };
      },
    },
    $queryRawUnsafe: async (sql: string) => {
      recorded.statements.push(`raw:UNSCOPED:${sql}`);
      return [];
    },
    $executeRawUnsafe: async (sql: string) => {
      recorded.statements.push(`exec:UNSCOPED:${sql}`);
      return 0;
    },
    $connect: async () => undefined,
  } as never;
}

const emptyRecord = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('tenant scope', () => {
  it('binds the tenant before every model query, in its own transaction', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;

    const rows = await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () =>
      client.probe.findMany({ where: { id: 'x' } })
    );

    expect(rows).toEqual([{ id: 'row-1' }]);
    expect(recorded.transactions).toBe(1);
    expect(recorded.statements[0]).toContain("set_config('app.current_tenant_id', 'tenant-a', true)");
    expect(recorded.statements).toHaveLength(1);
    expect(recorded.statements[0]).toContain("set_config('app.current_user_id', 'user-1', true)");
    // The delegate ran on the transaction client, not the raw client.
    expect(recorded.delegateCalls).toEqual(['probe.findMany:{"where":{"id":"x"}}']);
  });

  it('binds the tenant a consumer handler is given, so the scoped client can run inside it', async () => {
    // NexusConsumer wraps every handler in runWithTenant(event.tenantId, ...). The
    // tenant it binds has to be the one the scoped client reads, or a consumer in a
    // scoped service fails closed on its first query. This is that binding, from the
    // consumer side: the call below is the shape of a Kafka handler.
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;

    const rows = await runWithTenant('tenant-a', () => client.probe.findMany({ where: { id: 'x' } }));

    expect(rows).toEqual([{ id: 'row-1' }]);
    expect(recorded.statements[0]).toContain("set_config('app.current_tenant_id', 'tenant-a', true)");
    expect(recorded.delegateCalls).toEqual(['probe.findMany:{"where":{"id":"x"}}']);
    // And the binding does not outlive the handler.
    expect(currentTenantScope()).toBeUndefined();
  });

  it('binds the tenant for raw SQL too, so a raw query cannot escape the session', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;

    await runInTenantScope({ tenantId: 'tenant-b' }, () =>
      client.$queryRawUnsafe('SELECT 1 FROM "Probe"')
    );

    expect(recorded.transactions).toBe(1);
    expect(recorded.statements[0]).toContain("set_config('app.current_tenant_id', 'tenant-b', true)");
    expect(recorded.statements[1]).toBe('raw:SELECT 1 FROM "Probe"');
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;

    await expect(client.probe.findMany()).rejects.toThrow(/no tenant in scope/i);
    expect(recorded.transactions).toBe(0);
    expect(recorded.delegateCalls).toEqual([]);
  });

  it('passes through to the raw client only when explicitly allowed', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded), { onMissingTenant: 'unscoped' }) as any;

    const rows = await client.probe.findMany();
    expect(rows).toEqual([{ id: 'unscoped' }]);
    expect(recorded.transactions).toBe(0);
  });

  it('keeps the tenant in the async context a hook would leave behind', () => {
    enterTenantScope({ tenantId: 'tenant-c' });
    expect(currentTenantScope()).toEqual({ tenantId: 'tenant-c' });
  });

  it('escapes a quote in the tenant id rather than breaking the statement', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;
    await runInTenantScope({ tenantId: "tenant'x" }, () => client.probe.findMany());
    expect(recorded.statements[0]).toContain("'tenant''x'");
  });

  it('binds the tenant inside a transaction the caller opens', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;
    const created = await runInTenantScope({ tenantId: 'tenant-tx' }, () =>
      client.$transaction(async (tx: any) => tx.probe.create({ data: { subject: 'x' } }))
    );
    // The tenant is set inside the caller's transaction, before its first statement.
    expect(recorded.statements[0]).toContain('tenant-tx');
    expect(recorded.delegateCalls).toEqual(['probe.create:{"data":{"subject":"x"}}']);
    expect(created).toEqual({ id: 'row-2' });
  });

  it('refuses a caller-opened transaction with no tenant in scope', async () => {
    const recorded = emptyRecord();
    const client = createTenantScopedClient(fakePrisma(recorded)) as any;
    await expect(client.$transaction(async (tx: any) => tx.probe.findMany())).rejects.toThrow(
      /no tenant in scope/
    );
    expect(recorded.transactions).toBe(0);
  });

  /**
   * THE REGRESSION THIS EXISTS FOR: a public surface has no tenant to bind until
   * it has read the row its pin admits. If a pinned lookup is handed the scoped
   * client, the client refuses to open a transaction and the link fails for every
   * anonymous visitor — with no policy-level symptom, because no statement is
   * ever sent. Handing the helper the scoped client must still work.
   */
  describe('withPinnedSetting', () => {
    it('sets the pin and returns the row with no tenant in scope, given the scoped client', async () => {
      const recorded: Recorded = { statements: [], delegateCalls: [], transactions: 0 };
      const scoped = createTenantScopedClient(fakePrisma(recorded));

      const row = await withPinnedSetting(scoped, 'app.csat_token', 'tok-1', (tx) =>
        tx.probe.findMany({ where: { token: 'tok-1' } })
      );

      expect(row).toBeTruthy();
      expect(recorded.statements[0]).toContain('set_config');
      // It went through the raw client's transaction, not the scoped client's.
      expect(recorded.transactions).toBe(1);
    });

    it('works the same way when it is handed the raw client', async () => {
      const recorded: Recorded = { statements: [], delegateCalls: [], transactions: 0 };
      const raw = fakePrisma(recorded);

      const row = await withPinnedSetting(raw, 'app.deal_room_slug', 'slug-1', (tx) =>
        tx.probe.findMany({ where: { slug: 'slug-1' } })
      );

      expect(row).toBeTruthy();
      expect(recorded.statements[0]).toContain('set_config');
    });

    it('still refuses an ordinary transaction on the scoped client with no tenant', async () => {
      const recorded: Recorded = { statements: [], delegateCalls: [], transactions: 0 };
      const scoped = createTenantScopedClient(fakePrisma(recorded));

      await expect(scoped.$transaction(async (tx: any) => tx.probe.findMany({}))).rejects.toThrow(
        /no tenant in scope/
      );
    });
  });
});

/**
 * The transaction OPTIONS, which are not cosmetic.
 *
 * Prisma's interactive-transaction default maxWait is 2000 ms while these
 * services configure pool_timeout=10 s, so without explicit options a scoped
 * operation gives up on a busy pool two seconds in and returns P2028 where the
 * raw client would have queued. Measured at 40 concurrent requests on a pool of
 * 5 with a 202 ms statement: raw client 40/40 served, scoped client 20/40, the
 * rest 500. See src/__tests__/tenant-scope-pool.test.ts in activities-service
 * for the database-backed version of that measurement.
 */
describe('tenant scope transaction options', () => {
  const optionsSeen: Array<Record<string, unknown>> = [];
  const tx = {
    $executeRawUnsafe: async () => 1,
    $queryRawUnsafe: async () => [{ ok: true }],
    probe: { findMany: async () => [{ id: 'row-1' }] },
  };
  const clientWithOptions = () =>
    ({
      $transaction: async (fn: (c: unknown) => Promise<unknown>, opts?: Record<string, unknown>) => {
        optionsSeen.push(opts ?? {});
        return fn(tx);
      },
      probe: { findMany: async () => [{ id: 'raw' }] },
      $queryRawUnsafe: async () => [],
      $executeRawUnsafe: async () => 0,
    }) as never;

  it('gives every scoped operation an explicit maxWait and timeout by default', async () => {
    optionsSeen.length = 0;
    const client = createTenantScopedClient(clientWithOptions()) as any;

    await runInTenantScope({ tenantId: 'tenant-a' }, () => client.probe.findMany({ where: {} }));
    await runInTenantScope({ tenantId: 'tenant-a' }, () => client.$queryRawUnsafe('SELECT 1'));
    await runInTenantScope({ tenantId: 'tenant-a' }, () => client.$transaction(async () => 1));

    expect(optionsSeen).toHaveLength(3);
    for (const opts of optionsSeen) {
      expect(opts.maxWait).toBe(10_000);
      expect(opts.timeout).toBe(15_000);
    }
  });

  it('honours explicit maxWaitMs and timeoutMs', async () => {
    optionsSeen.length = 0;
    const client = createTenantScopedClient(clientWithOptions(), {
      maxWaitMs: 30_000,
      timeoutMs: 45_000,
    }) as any;

    await runInTenantScope({ tenantId: 'tenant-a' }, () => client.probe.findMany({ where: {} }));

    expect(optionsSeen[0]).toMatchObject({ maxWait: 30_000, timeout: 45_000 });
  });

  it('lets a caller tighten or widen the budget for its own transaction', async () => {
    optionsSeen.length = 0;
    const client = createTenantScopedClient(clientWithOptions()) as any;

    await runInTenantScope({ tenantId: 'tenant-a' }, () =>
      client.$transaction(async () => 1, { timeout: 60_000 })
    );

    expect(optionsSeen[0]).toMatchObject({ maxWait: 10_000, timeout: 60_000 });
  });
});
