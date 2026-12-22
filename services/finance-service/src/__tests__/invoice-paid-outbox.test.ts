/**
 * invoice.paid has to be written in the same transaction as the status change.
 *
 * The defect: the event was published after the transaction committed, straight
 * through the producer with `.catch(() => undefined)`. A publish failure was
 * silent and the invoice stayed PAID with finance never told, so the one event
 * that says money moved was the one event that could be lost without a trace.
 *
 * Assertions:
 *   1. An invoice that reaches PAID has exactly one outbox row, and it carries
 *      the topic, tenant and aggregate the consumer needs to reconcile - a row
 *      that exists but cannot be tied back to the invoice is still a failure.
 *   2. A retried reference adds no row and changes nothing (the guard stays
 *      after the status update, where it has always been).
 *   3. A payment transaction that fails leaves the invoice not PAID and no row,
 *      so the pair cannot disagree in either direction.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import { createInvoicesService } from '../services/invoices.service.js';

const URL = process.env.FINANCE_TEST_DATABASE_URL ?? '';
const TENANT = 'tenant-invoice-outbox';
const PAYMENTS_TOPIC = 'nexus.finance.payments';

const raw = new PrismaClient({ datasources: { db: { url: URL } } });
// The producer must not be what carries the event any more. If the service still
// calls it, the test says so instead of the fix silently keeping both paths.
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
      accountId: 'acct-outbox-1',
      invoiceNumber: `INV-${id}`,
      status: 'SENT',
      currency: 'USD',
      subtotal: '100.00',
      total: '100.00',
    },
  });

describe('invoice.paid goes through the outbox', () => {
  beforeAll(async () => {
    if (!URL) throw new Error('FINANCE_TEST_DATABASE_URL is not set');
    // Parallel order tests commit their own events in this database.
    await raw.outboxMessage.deleteMany({ where: { tenantId: TENANT } });
    await raw.$executeRawUnsafe(`DELETE FROM "Payment" WHERE "tenantId" = '${TENANT}'`);
    await raw.$executeRawUnsafe(`DELETE FROM "Invoice" WHERE "tenantId" = '${TENANT}'`);
    // Deterministic fault injection for assertion 3: a payment carrying the
    // reference below fails inside the transaction.
    await raw.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION outbox_test_boom() RETURNS trigger AS $$
      BEGIN
        IF NEW."tenantId" = '${TENANT}' AND NEW.reference = 'boom' THEN RAISE EXCEPTION 'injected payment failure'; END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
    `);
    await raw.$executeRawUnsafe(`DROP TRIGGER IF EXISTS outbox_test_boom_trg ON "Payment"`);
    await raw.$executeRawUnsafe(`
      CREATE TRIGGER outbox_test_boom_trg BEFORE INSERT ON "Payment"
      FOR EACH ROW EXECUTE FUNCTION outbox_test_boom();
    `);
  }, 60_000);

  afterAll(async () => {
    await raw.$executeRawUnsafe(`DROP TRIGGER IF EXISTS outbox_test_boom_trg ON "Payment"`);
    await raw.$disconnect();
  });

  it('an invoice that reaches PAID has one outbox row, tied back to the invoice', async () => {
    const inv = await seed('inv-paid');
    const service = createInvoicesService(raw as never, producer);
    await service.recordPayment(TENANT, inv.id, {
      amount: 100,
      currency: 'USD',
      method: 'CREDIT_CARD',
      reference: 'ref-paid',
    } as never);

    const rows = await raw.outboxMessage.findMany({ where: { tenantId: TENANT } });
    // eslint-disable-next-line no-console
    console.log('[invoice] outbox rows after PAID:', rows.length);
    expect(rows.length, 'an invoice reached PAID with no event to announce it').toBe(1);

    const row = rows[0];
    expect(row.topic).toBe(PAYMENTS_TOPIC);
    expect(row.tenantId).toBe(TENANT);
    expect(row.aggregateId, 'the row cannot be tied back to the invoice').toBe(inv.id);

    // The relay rebuilds the envelope from payload + headers, so both have to
    // carry what the consumer reads.
    const headers = row.headers as Record<string, unknown>;
    expect(headers.eventType).toBe('invoice.paid');
    expect(headers.tenantId).toBe(TENANT);
    const payload = row.payload as Record<string, unknown>;
    expect(payload.invoiceId).toBe(inv.id);
    expect(payload.accountId).toBe('acct-outbox-1');
    expect(Number(payload.amount)).toBe(100);

    // eslint-disable-next-line no-console
    console.log('[invoice] producer calls during the paid flow:', producerCalls.length);
    expect(producerCalls, 'the service still publishes straight through the producer').toHaveLength(0);
  }, 60_000);

  it('a retried reference adds no row and no second payment', async () => {
    // Part-paid on purpose: a retry against a fully PAID invoice is rejected
    // before it reaches the idempotency branch, so that path only runs while
    // the invoice still owes money.
    const inv = await raw.invoice.create({
      data: {
        id: 'inv-retry',
        tenantId: TENANT,
        accountId: 'acct-outbox-1',
        invoiceNumber: 'INV-inv-retry',
        status: 'SENT',
        currency: 'USD',
        subtotal: '200.00',
        total: '200.00',
      },
    });
    const service = createInvoicesService(raw as never, producer);
    const first = { amount: 100, currency: 'USD', method: 'CREDIT_CARD', reference: 'ref-retry' } as never;
    await service.recordPayment(TENANT, inv.id, first);
    const rowsAfterFirst = await raw.outboxMessage.count({ where: { tenantId: TENANT } });
    const paymentsAfterFirst = await raw.payment.count({ where: { invoiceId: inv.id } });
    await service.recordPayment(TENANT, inv.id, first);
    const rowsAfterSecond = await raw.outboxMessage.count({ where: { tenantId: TENANT } });
    const paymentsAfterSecond = await raw.payment.count({ where: { invoiceId: inv.id } });
    const reloaded = await raw.invoice.findUnique({ where: { id: inv.id } });
    // eslint-disable-next-line no-console
    console.log(
      '[invoice] retry: rows', rowsAfterFirst, '->', rowsAfterSecond,
      'payments', paymentsAfterFirst, '->', paymentsAfterSecond,
      'status', reloaded?.status
    );
    expect(paymentsAfterSecond, 'a retried reference recorded a second payment').toBe(paymentsAfterFirst);
    expect(rowsAfterSecond).toBe(rowsAfterFirst);
    expect(reloaded?.status).toBe('PARTIAL');
  }, 60_000);

  it('a failed payment transaction leaves the invoice not PAID and no row', async () => {
    const inv = await seed('inv-boom');
    const service = createInvoicesService(raw as never, producer);
    const before = await raw.outboxMessage.count({ where: { tenantId: TENANT } });
    const err = await service
      .recordPayment(TENANT, inv.id, {
        amount: 100,
        currency: 'USD',
        method: 'CREDIT_CARD',
        reference: 'boom',
      } as never)
      .catch((e: unknown) => e);
    // eslint-disable-next-line no-console
    console.log('[invoice] injected failure surfaced:', (err as Error)?.message?.slice(0, 60));
    const after = await raw.outboxMessage.count({ where: { tenantId: TENANT } });
    const reloaded = await raw.invoice.findUnique({ where: { id: inv.id } });
    expect(after, 'a failed transaction left an event behind').toBe(before);
    expect(reloaded?.status).not.toBe('PAID');
  }, 60_000);
});
