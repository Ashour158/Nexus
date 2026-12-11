/**
 * A write that names a tenant other than the bound one.
 *
 * The accessor binds the RLS session variable and runs every operation inside a
 * transaction, but it has never looked at the payload: `data.tenantId` was
 * whatever the caller sent. On a database with policies the row is refused by
 * the policy, and on a role-only database it lands - so the protection was an
 * operator setting rather than the code. These tests pin the code.
 *
 * A caller naming a tenant it is not bound to is either a bug or an attack, and
 * the two are indistinguishable from here, so the answer is a refusal, not a
 * silent rewrite to the bound tenant.
 */
import { describe, expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '../tenant-scope.js';

const BOUND = 'tenant-a';
const OTHER = 'tenant-b';

/** A Prisma-shaped double that records every delegate call it receives. */
function fakePrisma(recorded: string[]) {
  const delegate = {
    create: async (args: unknown) => {
      recorded.push(`create:${JSON.stringify(args)}`);
      return { id: 'row-1' };
    },
    createMany: async (args: unknown) => {
      recorded.push(`createMany:${JSON.stringify(args)}`);
      return { count: 1 };
    },
    upsert: async (args: unknown) => {
      recorded.push(`upsert:${JSON.stringify(args)}`);
      return { id: 'row-2' };
    },
    createManyAndReturn: async (args: unknown) => {
      recorded.push(`createManyAndReturn:${JSON.stringify(args)}`);
      return [{ id: 'row-4' }];
    },
    update: async (args: unknown) => {
      recorded.push(`update:${JSON.stringify(args)}`);
      return { id: 'row-3' };
    },
    updateMany: async (args: unknown) => {
      recorded.push(`updateMany:${JSON.stringify(args)}`);
      return { count: 1 };
    },
    findMany: async () => {
      recorded.push('findMany');
      return [];
    },
  };
  return {
    $transaction: async (fn: (client: unknown) => Promise<unknown>) =>
      fn({ $executeRawUnsafe: async () => 1, account: delegate }),
    account: delegate,
  };
}

const scopedFor = (recorded: string[]) =>
  createTenantScopedClient(fakePrisma(recorded) as never) as unknown as {
    account: Record<string, (args: unknown) => Promise<unknown>>;
  };

const inBound = <T>(fn: () => Promise<T>) => runInTenantScope({ tenantId: BOUND } as never, fn);

describe('a write naming another tenant is refused', () => {
  it('create: refused, with nothing executed', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    const err = await inBound(async () => scoped.account.create({ data: { tenantId: OTHER, name: 'x' } })).catch(
      (e: unknown) => e
    );
    expect(recorded, 'the write reached the database').toEqual([]);
    expect((err as Error)?.name).toBe('TenantMismatchError');
    expect((err as { statusCode?: number }).statusCode).toBe(403);
    expect((err as { code?: string }).code).toBe('TENANT_MISMATCH');
  });

  it('createMany: refused, with nothing executed', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(async () =>
      scoped.account.createMany({ data: [{ tenantId: BOUND, name: 'ok' }, { tenantId: OTHER, name: 'x' }] })
    ).catch(() => undefined);
    expect(recorded, 'the write reached the database').toEqual([]);
  });

  it('upsert: refused on its create payload, and on its update payload', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(async () =>
      scoped.account.upsert({
        where: { id: 'row-1' },
        create: { tenantId: OTHER, name: 'x' },
        update: { name: 'x' },
      })
    ).catch(() => undefined);
    expect(recorded, 'the write reached the database').toEqual([]);

    const second: string[] = [];
    const scoped2 = scopedFor(second);
    await inBound(async () =>
      scoped2.account.upsert({
        where: { id: 'row-1' },
        create: { tenantId: BOUND, name: 'x' },
        update: { tenantId: OTHER },
      })
    ).catch(() => undefined);
    expect(second, 'the update payload reached the database').toEqual([]);
  });

  // The guard throws SYNCHRONOUSLY out of the proxy, before scoped() returns a
  // promise, so these two catch either shape rather than assuming `.rejects`:
  // a caller doing `.catch()` without `await` sees a throw, not a rejection.
  const refusal = async (run: () => unknown): Promise<unknown> => {
    try {
      await run();
    } catch (err) {
      return err;
    }
    throw new Error('the write was not refused');
  };

  it('update: refused on a data payload naming another tenant', async () => {
    const recorded: string[] = [];
    const account = scopedFor(recorded).account;
    const err = await refusal(() =>
      inBound(() => account.update({ where: { id: 'row-3' }, data: { tenantId: OTHER, name: 'x' } }))
    );
    expect(err).toMatchObject({ statusCode: 403, code: 'TENANT_MISMATCH' });
    expect(recorded, 'the update reached the database').toEqual([]);
  });

  it('createManyAndReturn: refused, with nothing executed', async () => {
    const recorded: string[] = [];
    const account = scopedFor(recorded).account;
    const err = await refusal(() =>
      inBound(() => account.createManyAndReturn({ data: [{ tenantId: OTHER, name: 'x' }] }))
    );
    expect(err).toMatchObject({ statusCode: 403, code: 'TENANT_MISMATCH' });
    expect(recorded, 'the createManyAndReturn reached the database').toEqual([]);
  });

  it('updateMany: refused', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(async () =>
      scoped.account.updateMany({ where: { id: 'row-1' }, data: { tenantId: OTHER } })
    ).catch(() => undefined);
    expect(recorded, 'the write reached the database').toEqual([]);
  });
});

describe('correct writes are untouched', () => {
  it('a create naming the bound tenant runs', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(async () => scoped.account.create({ data: { tenantId: BOUND, name: 'x' } }));
    expect(recorded.length).toBe(1);
    expect(recorded[0]).toContain('create:');
  });

  it('a create naming no tenant runs', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(async () => scoped.account.create({ data: { name: 'x' } }));
    expect(recorded.length).toBe(1);
  });

  it('an update whose data names no tenant runs', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(() => scoped.account.update({ where: { id: 'row-1' }, data: { name: 'y' } }));
    expect(recorded.length).toBe(1);
    expect(recorded[0]).toContain('update:');
  });

  it('a read is not affected by a tenant in its arguments', async () => {
    const recorded: string[] = [];
    const scoped = scopedFor(recorded);
    await inBound(() => scoped.account.findMany({ where: { tenantId: OTHER } }));
    expect(recorded).toEqual(['findMany']);
  });
});
