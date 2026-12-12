/**
 * comm-service: the tenant is bound for the client and for every consumer
 * handler, and the public webhooks keep their pinned path.
 *
 * Proven without a database: this is the wiring. Three assertions:
 *   1. a model operation runs inside a transaction that sets
 *      app.current_tenant_id before the operation;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. a handler wrapped by tenantBound runs with the envelope's
 *      tenant in scope, and an envelope without one is refused.
 *
 * What it does not cover: the pin policies that make the two public webhooks
 * legal without a tenant (prisma/migrations/20261210140000_public_surface_policies),
 * and the two pollers, which are still on runCrossTenant. Both are named in the
 * pull request rather than implied by a green test.
 */
import { describe, expect, it } from 'vitest';
import { currentTenantScope, runInTenantScope } from '@nexus/service-utils';
import { createCommPrisma } from '../prisma.js';
import { tenantBound } from '../consumers/tenant-bound.js';

interface Recorded {
  statements: string[];
  delegateCalls: string[];
  transactions: number;
}

function fakeBase(rec: Recorded) {
  let hook: ((params: any) => Promise<unknown>) | null = null;
  const raw = (model: string, op: string) => async () => {
    rec.delegateCalls.push(`${model}.${op}`);
    return [{ id: 'row-1', tenantId: 'tenant-a' }];
  };
  const client = (inTx: boolean): any => ({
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
    emailTemplate: {
      findMany: async (args: unknown) => {
        if (hook && inTx) {
          return hook({ model: 'EmailTemplate', operation: 'findMany', args, query: () => raw('EmailTemplate', 'findMany')() });
        }
        return raw('EmailTemplate', 'findMany')();
      },
    },
  });
  return client(false);
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('comm-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createCommPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () =>
      prisma.emailTemplate.findMany({})
    );

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain(
      "SELECT set_config('app.current_tenant_id', 'tenant-a', true)"
    );
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createCommPrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.emailTemplate.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('runs a consumer handler inside the envelope tenant scope, and refuses one without a tenant', async () => {
    let handler: ((event: unknown, raw: unknown) => Promise<void>) | undefined;
    const consumer = {
      on: (_t: string, h: (event: unknown, raw: unknown) => Promise<void>) => {
        handler = h;
        return consumer;
      },
    } as any;

    let seen: string | undefined;
    consumer.on('quote.sent', tenantBound('quote.sent', async () => {
      seen = currentTenantScope()?.tenantId;
    }));

    await handler!({ tenantId: 'tenant-a', payload: {} }, {});
    expect(seen).toBe('tenant-a');

    await expect(handler!({ payload: {} }, {})).rejects.toThrow(/no tenantId on the envelope/);
  });
});
