/**
 * notes-service: the tenant is bound in the transaction that does the work.
 *
 * Proven without a database, because what is being proven is the wiring, not
 * Postgres: every model operation is routed through a transaction that sets
 * `app.current_tenant_id` before the operation runs, a query with no tenant in
 * scope is refused instead of run, and the outbox row a write announces is
 * written on that same transaction rather than on the client.
 *
 * The client under test is the production shape: the outbox hook applied to the
 * base client, and the tenant-scoped wrapper outermost.
 */
import { describe, expect, it } from 'vitest';
import { runInTenantScope } from '@nexus/service-utils';
import { createNotesPrisma } from '../prisma.js';

interface Recorded {
  statements: string[];
  onBase: string[];
  delegateCalls: string[];
  transactions: number;
}

/**
 * A Prisma-shaped double. `$extends` records the hook and returns a client
 * whose delegates run it, the way Prisma runs query extensions inside an
 * interactive transaction (services/crm-service/__tests__/outbox-transaction.test.ts
 * proves that shape against a real server).
 */
function fakeBase(rec: Recorded) {
  let hook: ((params: any) => Promise<unknown>) | null = null;

  const raw = (model: string, op: string) => async () => {
    rec.delegateCalls.push(`${model}.${op}`);
    if (op === 'create') return { id: 'note-1', tenantId: 'tenant-a', content: 'body' };
    return [{ id: 'note-1', tenantId: 'tenant-a' }];
  };

  const client = (inTx: boolean): any => {
    const run = (model: string, op: string) => async (args: unknown) => {
      if (hook && inTx) {
        return hook({ model, operation: op, args, query: () => raw(model, op)() });
      }
      return raw(model, op)();
    };
    return {
      $executeRawUnsafe: async (sql: string) => {
        rec.statements.push(sql.replace(/\s+/g, ' ').trim());
        if (!inTx) rec.onBase.push(sql.replace(/\s+/g, ' ').trim().slice(0, 60));
        return 1;
      },
      note: { findMany: run('Note', 'findMany'), create: run('Note', 'create') },
      outboxMessage: { create: run('OutboxMessage', 'create') },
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
    // Chaining, so the test compiles against the pre-conversion shape too:
    // the old client was `base.$extends(tenant).$extends(outbox)` with no
    // transaction anywhere, and that is what these assertions must reject.
    extended.$extends = (next: any) => {
      hook = next?.query?.$allModels?.$allOperations ?? hook;
      return extended;
    };
    return extended;
  };
  return base;
}

const fresh = (): Recorded => ({ statements: [], onBase: [], delegateCalls: [], transactions: 0 });

describe('notes-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createNotesPrisma(() => fakeBase(rec)) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () => prisma.note.findMany({}));

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain(
      "SELECT set_config('app.current_tenant_id', 'tenant-a', true)"
    );
    expect(rec.delegateCalls).toContain('Note.findMany');
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createNotesPrisma(() => fakeBase(rec)) as any;

    await expect(prisma.note.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('keeps the outbox event, on the same transaction as the write', async () => {
    const rec = fresh();
    const prisma = createNotesPrisma(() => fakeBase(rec)) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () =>
      prisma.note.create({ data: { content: 'body' } })
    );

    const outboxInsert = rec.statements.find((s) => s.includes('INSERT INTO "OutboxMessage"'));
    expect(outboxInsert, 'the note create still publishes its event').toBeTruthy();
    expect(rec.onBase, 'nothing ran on the unscoped client').toEqual([]);
  });
});
