import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = (service: string, name: string) => readFileSync(
  resolve(__dirname, '../../../../', service, 'prisma/migrations', name, 'migration.sql'), 'utf8');

it('queues source revisions atomically, including transfers, restore, hard deletion and cancellation', async () => {
  const pg = new PGlite();
  try {
    for (const kind of ['order', 'contact']) {
      const service = kind === 'order' ? 'finance-service' : 'crm-service';
      const init = migration(service, '00000000000000_init');
      const ddl = migration(service, '20270108110000_reporting_' + kind + '_snapshot');
      const guard = migration(service, '20270108130000_reporting_' + kind + '_clock_guard');
      const patch = migration(service, '20270108120000_reporting_' + kind + '_revision');
      await pg.exec(/CREATE TABLE "OutboxMessage" \([\s\S]*?\n\);/.exec(init)![0]);
      if (kind === 'order') {
        await pg.exec(/CREATE TYPE "SalesOrderStatus" AS ENUM [^;]+;/.exec(init)![0]);
        const guard = migration(service, '20270108130000_reporting_' + kind + '_clock_guard');
      const patch = migration(service, '20270108120000_reporting_' + kind + '_revision');
      await pg.exec(/CREATE TABLE "SalesOrder" \([\s\S]*?\n\);/.exec(init)![0]);
        await pg.exec('ALTER TABLE "SalesOrder" ALTER COLUMN total TYPE decimal(19,3)');
        await pg.exec(ddl);
        await pg.exec(`
          INSERT INTO "SalesOrder" (id, "tenantId", "accountId", "ownerId", "orderNumber", name, currency, total, "updatedAt")
            VALUES ('o','tenant','account','user','001','Private','KWD', 12.345, now());
        `);
        await pg.exec(patch);
        await pg.exec(guard);
        const previous = await pg.query<{ revision: string }>('SELECT "reportingRevision"::text AS revision FROM "SalesOrder"');
        await pg.exec(`UPDATE "SalesOrder" SET status = 'CONFIRMED', "quoteId" = 'q'`);
        const current = await pg.query<{ revision: string }>('SELECT "reportingRevision"::text AS revision FROM "SalesOrder"');
        await pg.exec(`UPDATE "SalesOrder" SET name = 'Changed', "updatedAt" = now()`);
        const renamed = await pg.query<{ revision: string }>('SELECT "reportingRevision"::text AS revision FROM "SalesOrder"');
        expect(renamed.rows).toEqual(current.rows);
        expect(Number(previous.rows[0]!.revision) + 1).toBeLessThan(Number(current.rows[0]!.revision));
        await pg.exec(`BEGIN; UPDATE "SalesOrder" SET total = 999; ROLLBACK;`);
        await pg.exec(`UPDATE "SalesOrder" SET status = 'CANCELLED'`);
      } else {
        await pg.exec(`CREATE TABLE "Contact" (id text, "tenantId" text, "accountId" text, "ownerId" text,
          "isActive" boolean, "createdAt" timestamp, "updatedAt" timestamp, "deletedAt" timestamp, email text)`);
        await pg.exec(ddl);
        await pg.exec(`
          INSERT INTO "Contact" VALUES ('c','tenant','a','u',true,now(),now(),null,'private');
        `);
        await pg.exec(patch);
        await pg.exec(guard);
        await pg.exec(`
          UPDATE "Contact" SET "accountId" = 'b', "ownerId" = 'v';
        `);
        const before = await pg.query('SELECT "reportingRevision"::text FROM "Contact"');
        await pg.exec(`UPDATE "Contact" SET email = null, "updatedAt" = now()`);
        expect((await pg.query('SELECT "reportingRevision"::text FROM "Contact"')).rows).toEqual(before.rows);
        await pg.exec(`
          UPDATE "Contact" SET "deletedAt" = now();
          UPDATE "Contact" SET "deletedAt" = null;
          DELETE FROM "Contact";
        `);
      }
      const { rows } = await pg.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM "OutboxMessage" WHERE "tenantId" = 'tenant' AND status = 'PENDING'
          ORDER BY (payload->>'writtenUs')::bigint`);
      const values = rows.map(r => r.payload);
      expect(new Set(values.map(v => v.writtenUs)).size).toBe(values.length);
      for (let i = 1; i < values.length; i++) {
        // A delayed repair of the earlier revision stays behind live changes.
        expect(Number(values[i - 1]?.writtenUs) + 1).toBeLessThan(Number(values[i]?.writtenUs));
      }
      expect(JSON.stringify(values).toLowerCase()).not.toContain('private');
      if (kind === 'order') {
        expect(values.map(v => v.status)).toEqual(['DRAFT', 'CONFIRMED', 'CANCELLED']);
        expect(values[2]).toMatchObject({ quoteId: 'q', total: '12.345', currency: 'KWD' });
      } else {
        expect(values.map(v => !!v.deletedAt)).toEqual([false, false, true, false, true]);
        expect(values[1]).toMatchObject({ accountId: 'b', ownerId: 'v' });
      }
      await pg.exec('DROP TABLE "OutboxMessage"');
    }
  } finally {
    await pg.close();
  }
}, 60_000);
