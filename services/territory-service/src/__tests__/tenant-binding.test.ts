/**
 * territory-service: the tenant is bound for the client, for every internal
 * route and for every consumer handler.
 *
 * Proven without a database. Three assertions:
 *   1. a model operation runs inside a transaction that sets
 *      app.current_tenant_id before the operation;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. a handler wrapped by tenantBound runs with the envelope's
 *      tenant in scope, and an envelope without one is refused.
 *
 * What it does not cover: the policies themselves (including the derived
 * TerritoryRule policy in prisma/migrations/20261212140000_*), which need a
 * server, and the internal routes' handler bodies, which are bound with
 * runInTenantScope and are covered by assertion 1's mechanism.
 */
import { describe, expect, it } from 'vitest';
import { currentTenantScope, runInTenantScope } from '@nexus/service-utils';
import { createTerritoryPrisma, territoryDatabaseOptions } from '../prisma.js';
import { tenantBound } from '../consumers-tenant-bound.js';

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
    $on: () => {},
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
    territory: {
      findMany: async (args: unknown) => {
        if (hook && inTx) {
          return hook({ model: 'Territory', operation: 'findMany', args, query: () => raw('Territory', 'findMany')() });
        }
        return raw('Territory', 'findMany')();
      },
    },
  });
  return client(false);
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('territory-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createTerritoryPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () => prisma.territory.findMany({}));

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain("SELECT set_config('app.current_tenant_id', 'tenant-a', true)");
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createTerritoryPrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.territory.findMany({})).rejects.toThrow(/no tenant in scope/);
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
    consumer.on('lead.created', tenantBound('lead.created', async () => {
      seen = currentTenantScope()?.tenantId;
    }));

    await handler!({ tenantId: 'tenant-a', payload: {} }, {});
    expect(seen).toBe('tenant-a');

    await expect(handler!({ payload: {} }, {})).rejects.toThrow(/no tenantId on the envelope/);
  });
});

describe('territory database selection', () => {
  it('uses the schema migration target and never falls back to a CRM replica', () => {
    const env = { DATABASE_URL:'postgresql://local/crm', DATABASE_READ_REPLICA_URL:'postgresql://replica/crm',
      TERRITORY_DATABASE_URL:'postgresql://local/territory' };
    expect(territoryDatabaseOptions(env)).toMatchObject({writeUrl:env.TERRITORY_DATABASE_URL, readReplicaUrl:''});
    expect(territoryDatabaseOptions({...env, TERRITORY_DATABASE_READ_REPLICA_URL:'postgresql://replica/territory'}))
      .toMatchObject({readReplicaUrl:'postgresql://replica/territory'});
  });
  it('honors the service-specific Compose environment and rejects missing configuration', () => {
    const env = {DATABASE_URL:'postgresql://local/territory',DATABASE_READ_REPLICA_URL:'postgresql://replica/territory'};
    expect(territoryDatabaseOptions(env)).toMatchObject({writeUrl:env.DATABASE_URL, readReplicaUrl:env.DATABASE_READ_REPLICA_URL});
    expect(() => territoryDatabaseOptions({})).toThrow('TERRITORY_DATABASE_URL');
  });
});
