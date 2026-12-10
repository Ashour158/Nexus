/**
 * The outbox row has to share the write's connection and the write's commit.
 *
 * Assertions against a real database and the real extended client, because the
 * defect lives in the layer a stub would replace:
 *
 *   1. A write that rolls back publishes nothing.
 *   2. Three concurrent writes at connectionLimit 3 do not stall the next read.
 *   3. After a failed transaction the ambient store is empty, and a plain write
 *      in the same async chain still succeeds and publishes exactly once. This
 *      is the leak assertion: a store that outlives its transaction would
 *      attribute a later write to a transaction that already failed.
 *
 * The client under test is the production shape: the extension on the raw
 * client, the tenant-scoped wrapper outermost (services/crm-service/src/server.ts:31).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { OutboxPublisher } from '@nexus/outbox';
import { getAmbientTransaction } from '@nexus/shared-types';

const URL = process.env.OUTBOX_TEST_DATABASE_URL ?? '';
const TENANT = 'tenant-outbox-tx';

const raw = new PrismaClient({ datasources: { db: { url: URL } } });
const publisher = new OutboxPublisher('crm-service');
let ext: any;

const extended: any = raw.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }: any) {
        const result = await query(args);
        // Kept on purpose: a suite that can say which transaction it saw is
        // worth more than one that only says pass.
        // eslint-disable-next-line no-console
        console.log('[ambient]', model, operation, getAmbientTransaction() ? 'TX' : 'none');
        if (['create', 'update', 'delete', 'upsert'].includes(operation) && result) {
          const record = result as Record<string, unknown>;
          const tenantId = record.tenantId as string | undefined;
          if (tenantId) {
            await publisher.publish(extended, 'nexus.crm.accounts', record, {
              eventType: `${String(model).toLowerCase()}.updated`,
              tenantId,
              aggregateId: record.id as string,
            });
          }
        }
        return result;
      },
    },
  },
});

const scoped = createTenantScopedClient(extended as Record<string, unknown>, {
  onMissingTenant: 'throw',
}) as any;
ext = scoped;

const inTenant = <T>(fn: () => Promise<T>) =>
  runInTenantScope({ tenantId: TENANT, userId: 'user-outbox-tx' } as never, fn);

describe('outbox row commits with the write', () => {
  beforeAll(async () => {
    if (!URL) throw new Error('OUTBOX_TEST_DATABASE_URL is not set');
    await raw.$executeRawUnsafe(`DELETE FROM "OutboxMessage"`);
    await raw.$executeRawUnsafe(`DELETE FROM "Account" WHERE "tenantId" = '${TENANT}'`);
    for (const i of [1, 2, 3]) {
      await raw.$executeRawUnsafe(
        `INSERT INTO "Account" (id, "tenantId", "ownerId", name, "createdAt", "updatedAt")
         VALUES ('acc-${i}', '${TENANT}', 'user-outbox-tx', 'Seed ${i}', NOW(), NOW())`
      );
    }
  }, 60_000);

  afterAll(async () => {
    await raw.$disconnect();
  });

  it('a write that rolls back publishes nothing', async () => {
    const before = await raw.outboxMessage.count();
    const failure = await inTenant(async () =>
      ext
        .$transaction(async (tx: any) => {
          await tx.account.create({
            data: { id: 'acc-rollback', tenantId: TENANT, ownerId: 'user-outbox-tx', name: 'Rolls Back' },
          });
          throw new Error('rolled back on purpose');
        })
        .catch((err: unknown) => err)
    );
    expect((failure as Error).message).toContain('rolled back on purpose');
    const after = await raw.outboxMessage.count();
    expect(after, 'an outbox row survived the rollback of the write it announces').toBe(before);
  }, 60_000);

  it('three concurrent writes at connectionLimit 3 do not stall the next read', async () => {
    const started = Date.now();
    const outcome = await inTenant(async () => {
      await Promise.all(
        [1, 2, 3].map((i) => ext.account.update({ where: { id: `acc-${i}` }, data: { name: `Touched ${i}` } }))
      );
      await raw.$queryRaw`SELECT 1`;
    }).catch((err: unknown) => err);
    const elapsed = Date.now() - started;
    // eslint-disable-next-line no-console
    console.log(`[outbox-tx] three concurrent writes then a read: ${elapsed}ms`);
    expect(outcome, `pool stalled: ${(outcome as Error)?.message ?? ''}`).toBeUndefined();
    expect(elapsed).toBeLessThan(5_000);
  }, 60_000);

  it('after a failed transaction the store is empty and a plain write publishes once', async () => {
    await raw.$executeRawUnsafe(`DELETE FROM "OutboxMessage"`);
    const before = await raw.outboxMessage.count();
    await inTenant(async () => {
      await ext
        .$transaction(async (tx: any) => {
          await tx.account.create({ data: { id: 'acc-dies', tenantId: TENANT, ownerId: 'u', name: 'Dies' } });
          throw new Error('boom');
        })
        .catch(() => undefined);
      const leaked = getAmbientTransaction();
      // eslint-disable-next-line no-console
      console.log('[ambient] after failed transaction:', leaked ? 'LEAKED' : 'none');
      expect(leaked, 'the ambient store still holds a dead transaction').toBeUndefined();
      await ext.account.update({ where: { id: 'acc-1' }, data: { name: 'after-failure' } });
    });
    const after = await raw.outboxMessage.count();
    // eslint-disable-next-line no-console
    console.log('[ambient] rows added by the plain write:', after - before);
    expect(after - before).toBe(1);
  }, 60_000);
});
