/**
 * billing-service: the tenant is bound in the transaction that does the work, the public
 * webhook discovers its tenant through a pin, and the poller runs each tenant's passes
 * inside that tenant's scope.
 *
 * Assertions, no database:
 *   1. a model operation runs inside a transaction that sets app.current_tenant_id;
 *   2. a query with no tenant in scope is refused instead of run unscoped;
 *   3. the pin binds the Stripe identifier and reads on the raw client, in one
 *      transaction - the path the public webhook needs, which has no tenant to bind;
 *   4. the poller runs a tenant's passes inside that tenant's scope.
 *
 * What it does not cover: the pin policies (prisma/migrations/
 * 20261212180000_public_surface_policies) or the sweeper grants, which need a database.
 */
import { describe, expect, it, vi } from 'vitest';
import { currentTenantScope, runInTenantScope } from '@nexus/service-utils';
import { createBillingPrisma } from '../prisma.js';
import { findInvoiceByStripeId, STRIPE_INVOICE_SETTING } from '../lib/pinned-lookup.js';
import { startSubscriptionPoller } from '../lib/subscription.poller.js';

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
  const client = (): any => ({
    $on: () => {},
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      rec.transactions += 1;
      return fn(client());
    },
    $executeRawUnsafe: async (sql: string) => {
      rec.statements.push(sql.replace(/\s+/g, ' ').trim());
      return 1;
    },
    $queryRawUnsafe: async (sql: string, ...values: unknown[]) => {
      rec.statements.push(`${sql.replace(/\s+/g, ' ').trim()} :: ${values.join(',')}`);
      return 1;
    },
    invoice: {
      findMany: async () => raw('Invoice', 'findMany')(),
      findFirst: async () => raw('Invoice', 'findFirst')(),
    },
  });
  return client();
}

const fresh = (): Recorded => ({ statements: [], delegateCalls: [], transactions: 0 });

describe('billing-service tenant binding', () => {
  it('binds app.current_tenant_id in the transaction before the operation runs', async () => {
    const rec = fresh();
    const prisma = createBillingPrisma(() => fakeBase(rec) as any) as any;

    await runInTenantScope({ tenantId: 'tenant-a' }, () => prisma.invoice.findMany({}));

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain("SELECT set_config('app.current_tenant_id', 'tenant-a', true)");
  });

  it('refuses a query with no tenant in scope instead of running it unscoped', async () => {
    const rec = fresh();
    const prisma = createBillingPrisma(() => fakeBase(rec) as any) as any;

    await expect(prisma.invoice.findMany({})).rejects.toThrow(/no tenant in scope/);
    expect(rec.delegateCalls).toEqual([]);
  });

  it('the pin binds the Stripe identifier and reads in one transaction', async () => {
    const rec = fresh();
    const row = await findInvoiceByStripeId(fakeBase(rec) as any, 'in_test123');

    expect(rec.transactions).toBe(1);
    expect(rec.statements[0]).toContain('SELECT set_config($1, $2, true)');
    expect(rec.statements[0]).toContain(`${STRIPE_INVOICE_SETTING},in_test123`);
    expect(row).toEqual({ id: 'row-1', tenantId: 'tenant-a' });
  });

  it('runs the poller passes inside each swept tenant scope', async () => {
    const seen: Array<string | undefined> = [];
    const prisma = {
      invoice: {
        findMany: vi.fn(async () => {
          seen.push(currentTenantScope()?.tenantId);
          return [];
        }),
      },
      subscription: { findMany: vi.fn(async () => []) },
    } as any;

    const poller = startSubscriptionPoller(
      prisma,
      { publish: async () => undefined } as any,
      async () => ['tenant-a', 'tenant-b'],
      { intervalMs: 60_000, log: { info: () => {}, warn: () => {}, error: () => {} } }
    );

    await poller.runOnce();
    poller.stop();

    expect(seen.slice(0, 2)).toEqual(['tenant-a', 'tenant-b']);
  });
});
