/**
 * Option (b): leave crm's chain as it is, and give the outbox hook a
 * transaction where crm already opens one - by overriding $transaction on the
 * extended client so the callback runs with that transaction published to the
 * ambient store.
 *
 * No createTenantScopedClient, no change to how crm scopes queries.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { OutboxPublisher } from '@nexus/outbox';
import { runInAmbientTransaction } from '@nexus/shared-types';

const URL = process.env.OUTBOX_TEST_DATABASE_URL ?? '';
const TENANT = 'tenant-outbox-tx';

const base = new PrismaClient({ datasources: { db: { url: URL } } });
const publisher = new OutboxPublisher('crm-service');

const withOutbox = (client: any): any =>
  client.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }: any) {
          const result = await query(args);
          if (['create', 'update', 'delete', 'upsert'].includes(operation) && result) {
            const record = result as Record<string, unknown>;
            const tenantId = record.tenantId as string | undefined;
            if (tenantId) {
              await publisher.publish(client, 'nexus.crm.accounts', record, {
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

// The outbox hook first, then a client-level $transaction override that
// publishes the transaction it opens.
const hooked = withOutbox(base);
const crm: any = hooked.$extends({
  client: {
    $transaction(fn: any, ...rest: any[]) {
      if (typeof fn !== 'function') return (hooked as any).$transaction(fn, ...rest);
      return (hooked as any).$transaction(
        (tx: any) => runInAmbientTransaction(tx, () => fn(tx)),
        ...rest
      );
    },
  },
});

// Negative control: the same client without the $transaction override, which is
// crm today. This test documents the defect rather than asserting the fix.
const crmToday: any = withOutbox(base);

describe('option (b): ambient set by crm own $transaction', () => {
  beforeAll(async () => {
    await base.$executeRawUnsafe(`DELETE FROM "OutboxMessage"`);
    await base.$executeRawUnsafe(`DELETE FROM "Account" WHERE "tenantId" = '${TENANT}'`);
  }, 60_000);

  afterAll(async () => {
    await base.$disconnect();
  });

  it('a rolled-back conversion publishes nothing', async () => {
    const before = await base.outboxMessage.count();
    const err = await crm
      .$transaction(async (tx: any) => {
        await tx.account.create({
          data: { id: 'acc-b', tenantId: TENANT, ownerId: 'u', name: 'B' },
        });
        throw new Error('rolled back on purpose');
      })
      .catch((e: unknown) => e);
    // eslint-disable-next-line no-console
    console.log('[b] rollback:', (err as Error)?.message);
    const after = await base.outboxMessage.count();
    // eslint-disable-next-line no-console
    console.log('[b] outbox rows before/after:', before, after);
    expect(after).toBe(before);
  }, 60_000);

  it('a committed conversion publishes exactly one row', async () => {
    const before = await base.outboxMessage.count();
    await crm.$transaction(async (tx: any) => {
      await tx.account.create({
        data: { id: 'acc-commit', tenantId: TENANT, ownerId: 'u', name: 'Committed' },
      });
    });
    const after = await base.outboxMessage.count();
    // eslint-disable-next-line no-console
    console.log('[b] committed rows added:', after - before);
    expect(after - before).toBe(1);
  }, 60_000);

  it('NEGATIVE CONTROL: without the override, a rolled-back conversion leaves its outbox row', async () => {
    await base.$executeRawUnsafe(`DELETE FROM "OutboxMessage"`);
    const before = await base.outboxMessage.count();
    await crmToday
      .$transaction(async (tx: any) => {
        await tx.account.create({ data: { id: 'acc-c', tenantId: TENANT, ownerId: 'u', name: 'C' } });
        throw new Error('rolled back on purpose');
      })
      .catch(() => undefined);
    const after = await base.outboxMessage.count();
    console.log('[b-control] outbox rows before/after:', before, after);
    expect(after).toBe(before + 1);
  }, 60_000);
});
