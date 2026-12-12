/**
 * document-service: the tenant is bound in the transaction that does the work.
 *
 * Proven without a database. Three assertions:
 *   1. a model operation runs inside a transaction that sets
 *      app.current_tenant_id before the operation;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. the GraphQL context refuses a request whose tenant the server did not
 *      verify, and uses the server's value when it has one.
 *
 * What it does not cover: the policies themselves, including the derived
 * DocumentVersion / DocumentPermission policies this conversion makes live, which
 * need a server and belong in tests/tenant-isolation/.
 */
import { describe, expect, it } from 'vitest';
import { runInTenantScope } from '@nexus/service-utils';
import { createDocumentPrisma } from '../prisma.js';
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
    document: {
      findMany: async (args: unknown) => {
        if (hook && inTx) {
          return hook({ model: 'Document', operation: 'findMany', args, query: () => raw('Document', 'findMany')() });
        }
        return raw('Document', 'findMany')();
      },
    },
  });
  return client(false);
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('document-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createDocumentPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () => prisma.document.findMany({}));

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain("SELECT set_config('app.current_tenant_id', 'tenant-a', true)");
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createDocumentPrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.document.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('the GraphQL context refuses a caller-supplied tenant and uses the verified one', async () => {
    const create = buildContext({} as any);
    await expect(
      create({ request: new Request('http://documents/graphql', { headers: { 'x-tenant-id': 'tenant-b' } }) })
    ).rejects.toThrow(/no verified tenant/);

    const ctx = await create({
      request: new Request('http://documents/graphql', {
        headers: { 'x-tenant-id': 'tenant-b', [VERIFIED_TENANT_HEADER]: 'tenant-a' },
      }),
    });
    expect(ctx.tenantId).toBe('tenant-a');
  });
});
