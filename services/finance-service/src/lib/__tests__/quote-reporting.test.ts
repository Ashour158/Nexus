import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const sql = (path: string) => readFileSync(resolve(__dirname, '../../../prisma', path), 'utf8');
const init = sql('migrations/00000000000000_init/migration.sql');
const migration = sql('migrations/20270107110000_quote_reporting_snapshot/migration.sql');
const check = sql('check-quote-reporting.sql');

it('queues atomic RFQ, DRQ and ordinary quote state changes without customer activity', async () => {
  const pg = new PGlite();
  try {
    await pg.exec([
      /CREATE TYPE "QuoteStatus" AS ENUM [^;]+;/.exec(init)![0],
      /CREATE TABLE "Quote" \([\s\S]*?\n\);/.exec(init)![0],
      /CREATE TABLE "OutboxMessage" \([\s\S]*?\n\);/.exec(init)![0],
      'ALTER TABLE "Quote" ALTER COLUMN total TYPE decimal(19,3);',
    ].join('\n'));
    await expect(pg.exec(check)).rejects.toThrow(/trigger unavailable/);
    await pg.exec(migration);
    await pg.exec(check);
    await pg.exec('ALTER TABLE "Quote" DISABLE TRIGGER reporting_quote_delta');
    await expect(pg.exec(check)).rejects.toThrow(/trigger unavailable/);
    await pg.exec(migration);
    await pg.exec(check);
    // An ordinary writer with no sequence grants can enqueue snapshots.
    await pg.exec(`
      CREATE ROLE writer;
      GRANT SELECT, INSERT, UPDATE ON "Quote" TO writer;
      GRANT SELECT, INSERT ON "OutboxMessage" TO writer;
      SET ROLE writer;
      BEGIN;
      INSERT INTO "Quote" (id, "tenantId", "dealId", "accountId", "ownerId", "quoteNumber",
        name, "rfqId", currency, total, "updatedAt") VALUES
        ('rfq', 't', 'd', 'a', 'o', '1', 'private', 'r', 'USD', 398, now()),
        ('q', 't', 'd', 'a', 'o', '2', 'private', null, 'EGP', 6800, now());
      UPDATE "Quote" SET status = 'PENDING_APPROVAL' WHERE id = 'q';
      UPDATE "Quote" SET status = 'DRAFT' WHERE id = 'q';
      UPDATE "Quote" SET status = 'PENDING_APPROVAL' WHERE id = 'q';
      UPDATE "Quote" SET status = 'DRAFT', total = 6460, version = 2 WHERE id = 'q';
      UPDATE "Quote" SET notes = 'private', total = total WHERE id = 'q';
      UPDATE "Quote" SET currency = 'KWD', total = 12.345 WHERE id = 'q';
      UPDATE "Quote" SET "archivedAt" = now() WHERE id = 'q';
      COMMIT;
      BEGIN;
      UPDATE "Quote" SET total = 1 WHERE id = 'q';
      ROLLBACK;
      RESET ROLE;
    `);
    const { rows } = await pg.query<{ payload: { status: string; total: string; writtenUs: number } }>(
      `SELECT * FROM "OutboxMessage" ORDER BY "aggregateId" DESC, (payload->>'writtenUs')::bigint`
    );
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row).toMatchObject({ topic: 'nexus.analytics.events', eventType: 'reporting.quote_snapshot',
        tenantId: 't', status: 'PENDING', retryCount: 0,
        headers: { eventType: 'reporting.quote_snapshot', source: 'finance-service', tenantId: 't' },
        payload: { tenantId: 't', accountId: 'a', dealId: 'd', updatedAt: expect.stringMatching(/Z$/) },
      });
      expect(JSON.stringify(row.payload)).not.toContain('private');
    }
    expect(new Set(rows.slice(1).map(r => r.payload.writtenUs)).size).toBe(rows.length - 1);
    expect(rows[0].payload).toMatchObject({ status: 'DRAFT', total: '398.000', currency: 'USD', archived: false });
    expect(rows.slice(1).map(r => [r.payload.status, r.payload.total])).toEqual([
      ['DRAFT', '6800.000'], ['PENDING_APPROVAL', '6800.000'], ['DRAFT', '6800.000'],
      ['PENDING_APPROVAL', '6800.000'], ['DRAFT', '6460.000'], ['DRAFT', '12.345'], ['DRAFT', '12.345'],
    ]);
    expect(rows.at(-1)?.payload).toMatchObject({ archived: true, currency: 'KWD' });
  } finally {
    await pg.close();
  }
}, 30000);
