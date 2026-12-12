/**
 * knowledge-service: the tenant is bound in the transaction that does the work.
 *
 * This service had a bare client - no extension, no scope - so every tenant filter was
 * a hand-written WHERE clause and the hand-written full-text queries in
 * services/knowledge.service.ts were the only thing keeping a search inside one tenant.
 *
 * Three assertions, no database:
 *   1. a model operation runs inside a transaction that sets app.current_tenant_id
 *      before the operation;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. the GraphQL context refuses a request whose tenant the server did not verify.
 *
 * What it does not cover: the policies themselves, and the raw full-text queries, which
 * run through the same transaction and are covered by assertion 1's mechanism rather
 * than by a test of their own.
 */
import { describe, expect, it } from 'vitest';
import { runInTenantScope } from '@nexus/service-utils';
import { createKnowledgePrisma } from '../prisma.js';
import { buildContext, VERIFIED_TENANT_HEADER } from '../graphql/context.js';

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
    kbArticle: {
      findMany: async (args: unknown) => {
        if (hook && inTx) {
          return hook({ model: 'KbArticle', operation: 'findMany', args, query: () => raw('KbArticle', 'findMany')() });
        }
        return raw('KbArticle', 'findMany')();
      },
    },
  });
  return client(false);
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('knowledge-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createKnowledgePrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () => prisma.kbArticle.findMany({}));

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain("SELECT set_config('app.current_tenant_id', 'tenant-a', true)");
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createKnowledgePrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.kbArticle.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('the GraphQL context refuses a caller-supplied tenant and uses the verified one', async () => {
    const create = buildContext({} as any);
    await expect(
      create({ request: new Request('http://knowledge/graphql', { headers: { 'x-tenant-id': 'tenant-b' } }) })
    ).rejects.toThrow(/no verified tenant/);

    const ctx = await create({
      request: new Request('http://knowledge/graphql', {
        headers: { 'x-tenant-id': 'tenant-b', [VERIFIED_TENANT_HEADER]: 'tenant-a' },
      }),
    });
    expect(ctx.tenantId).toBe('tenant-a');
  });
});
