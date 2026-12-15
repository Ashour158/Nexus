/**
 * notification-service: the tenant is bound for the client AND for every
 * consumer handler.
 *
 * Proven without a database. Three assertions:
 *   1. a model operation runs inside a transaction that sets
 *      app.current_tenant_id before the operation;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. a handler wrapped by tenantBound runs with the envelope's
 *      tenant in scope, so the preference lookups and the email/SMS/push sends
 *      are covered and not only the in-app write.
 *
 * The database behaviour - a policy refusing another tenant's row - needs a
 * server and belongs in tests/tenant-isolation/.
 */
import { describe, expect, it } from 'vitest';
import { currentTenantScope, runInTenantScope } from '@nexus/service-utils';
import { createNotificationPrisma } from '../prisma.js';
import { tenantBound } from '../consumers/tenant-bound.js';

interface Recorded {
  statements: string[];
  delegateCalls: string[];
  transactions: number;
}

function fakeBase(rec: Recorded) {
  const raw = (model: string, op: string) => async () => {
    rec.delegateCalls.push(`${model}.${op}`);
    return [{ id: 'row-1', tenantId: 'tenant-a' }];
  };
  let hook: ((params: any) => Promise<unknown>) | null = null;
  const client = (inTx: boolean): any => ({
    $on: () => {},
    // Chaining, so the test also compiles against the pre-conversion shape,
    // which was a single $extends with no transaction anywhere.
    $extends: (ext: any) => {
      hook = ext?.query?.$allModels?.$allOperations ?? hook;
      return client(inTx);
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      rec.transactions += 1;
      return fn(client(true));
    },
    $executeRawUnsafe: async (sql: string) => {
      rec.statements.push(sql.replace(/\s+/g, ' ').trim());
      return 1;
    },
    notification: {
      findMany: async (args: unknown) => {
        if (hook && inTx) return hook({ model: 'Notification', operation: 'findMany', args, query: () => raw('Notification', 'findMany')() });
        return raw('Notification', 'findMany')();
      },
    },
  });
  return client(false);
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('notification-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createNotificationPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () =>
      prisma.notification.findMany({})
    );

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain(
      "SELECT set_config('app.current_tenant_id', 'tenant-a', true)"
    );
    expect(rec.delegateCalls).toContain('Notification.findMany');
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createNotificationPrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.notification.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('runs a consumer handler inside the envelope tenant scope, and refuses an envelope with none', async () => {
    let handler: ((event: unknown) => Promise<void>) | undefined;
    const consumer = {
      on: (_type: string, h: (event: unknown) => Promise<void>) => {
        handler = h;
        return consumer;
      },
    } as any;

    let seen: string | undefined;
    consumer.on('deal.created', tenantBound('deal.created', async () => {
      seen = currentTenantScope()?.tenantId;
    }));

    await handler!({ tenantId: 'tenant-a', payload: {} });
    expect(seen).toBe('tenant-a');

    await expect(handler!({ payload: {} })).rejects.toThrow(/no tenantId on the envelope/);
  });
});
