/**
 * The outbox row a hook publishes has to share the write's transaction.
 *
 * Against a real database and the service's PRODUCTION client, because the
 * defect lives in exactly the layer a stub or a local reconstruction replaces:
 * the ambient store is set by whatever opens the transaction, so the question is
 * whether the client the service actually builds does that.
 *
 * That is why this file is written this way. It used to build its own client in
 * the test - hook, then a client-level `$transaction` override - and it ended
 * with
 *
 *   it('NEGATIVE CONTROL: without the override, a rolled-back conversion
 *       leaves its outbox row', ...) -> expect(after).toBe(before + 1)
 *
 * so CI ran green on a test asserting that a rolled-back write still publishes
 * its event. A test that constructs the client it is meant to be checking
 * cannot fail for the defect, and this one did not: it recorded the defect as
 * the expected result instead.
 *
 * The production client is imported, not rebuilt, so the assertion is about
 * services/crm-service/src/prisma.ts and nothing else.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { runWithTenant } from '@nexus/service-utils';

const URL = process.env.OUTBOX_TEST_DATABASE_URL ?? '';
const TENANT = 'tenant-outbox-tx';

let raw: PrismaClient;
let crm: any;

const outboxRows = () => (raw as any).outboxMessage.count();

describe('the outbox row a hook publishes commits with the write', () => {
  beforeAll(async () => {
    if (!URL) throw new Error('OUTBOX_TEST_DATABASE_URL is not set');
    // Both clients must see the same disposable database, even on a developer machine.
    vi.stubEnv('CRM_DATABASE_URL', URL);
    raw = new PrismaClient({ datasources: { db: { url: URL } } });
    const { createCrmPrisma } = await import('../prisma.js');
    crm = createCrmPrisma();
    await raw.$executeRawUnsafe(`DELETE FROM "OutboxMessage"`);
    await raw.$executeRawUnsafe(`DELETE FROM "Account" WHERE "tenantId" = '${TENANT}'`);
  }, 60_000);

  afterAll(async () => {
    try {
      await Promise.all([raw?.$disconnect(), crm?.$disconnect()]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The tenant has to be in scope for the write to be attempted at all: the
  // production client refuses an unscoped Account.create with TenantContextError,
  // and a caught refusal would look exactly like a rollback that published
  // nothing. That is how the first version of this test passed while proving
  // nothing, so the scope is explicit here.
  // runWithTenant, not runInTenantScope: the tenant extension on crm's own
  // client reads the request-context store, which is the one a request binds.
  // runInTenantScope fills the tenant-scope store that createTenantScopedClient
  // reads, and crm's client is not that client - which is the whole defect.
  const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(TENANT, fn);

  it('a rolled-back write publishes nothing', async () => {
    const before = await outboxRows();
    await inTenant(() =>
      crm
        .$transaction(async (tx: any) => {
          await tx.account.create({
            data: { id: 'acc-rollback', tenantId: TENANT, ownerId: 'u', name: 'Rolled back' },
          });
          throw new Error('rolled back on purpose');
        })
        .catch(() => undefined),
    );
    const after = await outboxRows();
    // The phantom event: without the ambient transaction the hook's INSERT runs
    // on a second connection and commits at once, so this is before + 1.
    expect(after).toBe(before);
  }, 60_000);

  it('a committed write publishes exactly one row', async () => {
    const before = await outboxRows();
    await inTenant(() =>
      crm.$transaction(async (tx: any) => {
        await tx.account.create({
          data: { id: 'acc-commit', tenantId: TENANT, ownerId: 'u', name: 'Committed' },
        });
      }),
    );
    const after = await outboxRows();
    expect(after - before).toBe(1);
  }, 60_000);
});
