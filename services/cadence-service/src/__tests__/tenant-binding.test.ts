/**
 * cadence-service: the tenant is bound in the transaction that does the work, at every
 * consumer handler, and around every step the runner processes.
 *
 * Proven without a database. Five assertions:
 *   1. a model operation runs inside a transaction that sets app.current_tenant_id
 *      before the operation;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. a consumer handler wrapped by tenantBound runs with the envelope's
 *      tenant in scope, and an envelope without one is refused;
 *   4. the step runner processes a swept execution inside that execution's tenant
 *      scope - the sweep reports the tenant, and every query after it runs bound;
 *   5. the runner does nothing when the sweep reports nothing.
 *
 * What it does not cover: the sweeper's own query, which needs a database and the
 * nexus_sweeper role (proved separately), and the policies.
 */
import { describe, expect, it, vi } from 'vitest';
import { currentTenantScope, runInTenantScope } from '@nexus/service-utils';
import { createCadencePrisma } from '../prisma.js';
import { tenantBound } from '../consumers-tenant-bound.js';
import { createQueueService } from '../services/queue.service.js';

interface Recorded {
  statements: string[];
  delegateCalls: string[];
  transactions: number;
}

function fakeBase(rec: Recorded) {
  let hook: ((params: any) => Promise<unknown>) | null = null;
  const raw = (model: string, op: string) => async () => {
    rec.delegateCalls.push(`${model}.${op}`);
    return [];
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
    cadenceTemplate: {
      findMany: async (args: unknown) => {
        if (hook && inTx) {
          return hook({ model: 'CadenceTemplate', operation: 'findMany', args, query: () => raw('CadenceTemplate', 'findMany')() });
        }
        return raw('CadenceTemplate', 'findMany')();
      },
    },
  });
  return client(false);
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('cadence-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createCadencePrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a', userId: 'user-1' }, () => prisma.cadenceTemplate.findMany({}));

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain("SELECT set_config('app.current_tenant_id', 'tenant-a', true)");
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createCadencePrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.cadenceTemplate.findMany({})).rejects.toThrow(/no tenant in scope/);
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
    consumer.on('activity.completed', tenantBound('activity.completed', async () => {
      seen = currentTenantScope()?.tenantId;
    }));

    await handler!({ tenantId: 'tenant-a', payload: {} }, {});
    expect(seen).toBe('tenant-a');

    await expect(handler!({ payload: {} }, {})).rejects.toThrow(/no tenantId on the envelope/);
  });

  it('processes a swept execution inside that execution tenant scope', async () => {
    const seen: Array<string | undefined> = [];
    const prisma = {
      stepExecution: {
        findFirst: vi.fn(async () => {
          seen.push(currentTenantScope()?.tenantId);
          return null; // nothing to do beyond proving the scope
        }),
      },
    } as any;
    const queue = createQueueService(prisma, {} as any, async () => [
      { executionId: 'exec-1', tenantId: 'tenant-a' },
    ]);

    const result = await queue.processQueue();

    expect(seen).toEqual(['tenant-a']);
    expect(result).toEqual({ processed: 1 });
  });

  it('does nothing when the sweep reports nothing', async () => {
    const prisma = { stepExecution: { findFirst: vi.fn() } } as any;
    const queue = createQueueService(prisma, {} as any, async () => []);

    const result = await queue.processQueue();

    expect(prisma.stepExecution.findFirst).not.toHaveBeenCalled();
    expect(result).toEqual({ processed: 0 });
  });
});
