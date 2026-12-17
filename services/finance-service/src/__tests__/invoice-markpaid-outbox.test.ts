/**
 * mark-paid: the human path, where an invoice is marked paid by a person and
 * the event that announces it has to commit with the status change.
 *
 * Before the fix the update committed on its own and the publish followed with
 * `.catch(() => undefined)`. A failure in that publish left the invoice PAID
 * with no invoice.paid anywhere, silently - on the one path a finance person
 * repeats and retries, and the one where they cannot tell by hand which
 * invoices actually reconciled.
 *
 * Assertions:
 *   1. A successful mark-paid leaves the invoice PAID with exactly one outbox
 *      row tied back to it, and the producer is never called.
 *   2. A mark-paid that fails partway leaves the invoice in its previous
 *      status, with no row. This is the new behaviour the transaction buys.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import { createInvoicesService } from '../services/invoices.service.js';

const URL = process.env.FINANCE_TEST_DATABASE_URL ?? '';
const TENANT = 'tenant-invoice-markpaid';
const PAYMENTS_TOPIC = 'nexus.finance.payments';

const raw = new PrismaClient({ datasources: { db: { url: URL } } });
const producerCalls: unknown[] = [];
const producer = {
  publish: async (topic: string, message: unknown) => {
    producerCalls.push({ topic, message });
  },
} as never;

const seed = (id: string) =>
  raw.invoice.create({
    data: {
      id,
      tenantId: TENANT,
      accountId: 'acct-markpaid-1',
      invoiceNumber: `INV-${id}`,
      status: 'SENT',
      currency: 'USD',
      subtotal: '250.00',
      total: '250.00',
    },
  });

describe('mark-paid goes through the outbox', () => {
  beforeAll(async () => {
    if (!URL) throw new Error('FINANCE_TEST_DATABASE_URL is not set');
    await raw.outboxMessage.deleteMany({ where: { tenantId: TENANT } });
    await raw.payment.deleteMany({ where: { tenantId: TENANT } });
    await raw.$executeRawUnsafe(`DELETE FROM "Invoice" WHERE "tenantId" = '${TENANT}'`);
    // Fault injection on the EVENT write, not on the status change: that is the
    // half-applied case. Before the fix the update committed and the publish
    // that followed was swallowed, leaving the invoice PAID with no event. With
    // the transaction, a failure here takes the status change down with it.
    await raw.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION markpaid_test_boom() RETURNS trigger AS $$
      BEGIN
        IF NEW."correlationId" LIKE 'invoice.paid:inv-boom%' THEN
          RAISE EXCEPTION 'injected outbox write failure';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
    `);
    await raw.$executeRawUnsafe(`DROP TRIGGER IF EXISTS markpaid_test_boom_trg ON "OutboxMessage"`);
    await raw.$executeRawUnsafe(`
      CREATE TRIGGER markpaid_test_boom_trg BEFORE INSERT ON "OutboxMessage"
      FOR EACH ROW EXECUTE FUNCTION markpaid_test_boom();
    `);
  }, 60_000);

  afterAll(async () => {
    await raw.$executeRawUnsafe(`DROP TRIGGER IF EXISTS markpaid_test_boom_trg ON "OutboxMessage"`);
    await raw.$disconnect();
  });

  it('a successful mark-paid writes one outbox row and calls no producer', async () => {
    const inv = await seed('inv-markpaid');
    const service = createInvoicesService(raw as never, producer);
    const updated = await service.markPaid(TENANT, inv.id);
    expect(updated.status).toBe('PAID');
    expect(await raw.payment.count({ where: { tenantId: TENANT, invoiceId: inv.id, status: 'COMPLETED' } })).toBe(1);

    const rows = await raw.outboxMessage.findMany({ where: { tenantId: TENANT } });
    // eslint-disable-next-line no-console
    console.log('[markpaid] outbox rows after markPaid:', rows.length);
    expect(rows.length, 'the invoice is PAID with no event to announce it').toBe(1);

    const row = rows[0];
    expect(row.topic).toBe(PAYMENTS_TOPIC);
    expect(row.tenantId).toBe(TENANT);
    expect(row.aggregateId).toBe(inv.id);
    const headers = row.headers as Record<string, unknown>;
    expect(headers.eventType).toBe('invoice.paid');
    const payload = row.payload as Record<string, unknown>;
    expect(payload.invoiceId).toBe(inv.id);
    expect(payload.accountId).toBe('acct-markpaid-1');
    expect(Number(payload.amount)).toBe(250);
    expect(payload.markedPaid).toBe(true);
    // eslint-disable-next-line no-console
    console.log('[markpaid] producer calls:', producerCalls.length);
    expect(producerCalls).toHaveLength(0);
  }, 60_000);

  it('a mark-paid that fails partway leaves the previous status and no row', async () => {
    const inv = await seed('inv-boom-markpaid');
    const service = createInvoicesService(raw as never, producer);
    const before = await raw.outboxMessage.count({ where: { tenantId: TENANT } });
    const err = await service.markPaid(TENANT, inv.id).catch((e: unknown) => e);
    // eslint-disable-next-line no-console
    console.log('[markpaid] injected failure surfaced:', (err as Error)?.message?.slice(0, 60));
    const after = await raw.outboxMessage.count({ where: { tenantId: TENANT } });
    const reloaded = await raw.invoice.findUnique({ where: { id: inv.id } });
    // eslint-disable-next-line no-console
    console.log('[markpaid] status after failed markPaid:', reloaded?.status, 'rows', before, '->', after);
    expect(reloaded?.status, 'a failed mark-paid left the invoice PAID').toBe('SENT');
    expect(after, 'a failed mark-paid left an event behind').toBe(before);
  }, 60_000);
});
