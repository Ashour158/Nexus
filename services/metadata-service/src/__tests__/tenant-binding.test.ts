/**
 * metadata-service: the tenant is bound in the transaction that does the work.
 *
 * Proven without a database, because what is proven here is the wiring: every
 * model operation runs inside a transaction that sets `app.current_tenant_id`
 * before the operation, and a query with no tenant in scope is refused instead
 * of running unscoped. The database behaviour - a policy refusing another
 * tenant's row, and DuplicateRecord inheriting its tenant through its parent -
 * needs a server and belongs in tests/tenant-isolation/.
 */
import { describe, expect, it } from 'vitest';
import { runInTenantScope } from '@nexus/service-utils';
import { createMetadataPrisma } from '../prisma.js';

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
  const client = (inTx: boolean): any => {
    const run = (model: string, op: string) => async (args: unknown) => {
      if (hook && inTx) return hook({ model, operation: op, args, query: () => raw(model, op)() });
      return raw(model, op)();
    };
    return {
      // metadata-service has no Prisma extension, so the scoped client opens the
      // transaction on the base client itself.
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        rec.transactions += 1;
        return fn(client(true));
      },
      $executeRawUnsafe: async (sql: string) => {
        rec.statements.push(sql.replace(/\s+/g, ' ').trim());
        return 1;
      },
      customFieldDefinition: { findMany: run('CustomFieldDefinition', 'findMany') },
      duplicateRecord: { findMany: run('DuplicateRecord', 'findMany') },
    };
  };
  const base = client(false);
  base.$extends = (ext: any) => {
    hook = ext?.query?.$allModels?.$allOperations ?? null;
    const extended = client(false);
    extended.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      rec.transactions += 1;
      return fn(client(true));
    };
    extended.$extends = (next: any) => {
      hook = next?.query?.$allModels?.$allOperations ?? hook;
      return extended;
    };
    return extended;
  };
  return base;
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('metadata-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createMetadataPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () =>
      prisma.customFieldDefinition.findMany({})
    );

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain(
      "SELECT set_config('app.current_tenant_id', 'tenant-a', true)"
    );
    expect(rec.delegateCalls).toContain('CustomFieldDefinition.findMany');
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createMetadataPrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.customFieldDefinition.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('binds the child table too, which the old skipModels set excluded', async () => {
    const rec = fresh();
    const prisma = createMetadataPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () =>
      prisma.duplicateRecord.findMany({})
    );

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain('app.current_tenant_id');
  });
});
