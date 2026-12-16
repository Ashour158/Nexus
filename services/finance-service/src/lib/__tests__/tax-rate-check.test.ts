/**
 * The CHECK on "TaxRate"."rate", run against the migration's own SQL.
 *
 * Engine: PGlite, a real PostgreSQL compiled to WASM, in process. It is not a Postgres
 * server and not the deploy's Postgres version. Where a job has a real server, the
 * server is the proof and this is not a substitute for it. It proves the constraint's SQL and the
 * behaviours that matter (accepts 0 and 0.15, refuses 15, NaN and negatives, leaves an
 * existing bad row alone until VALIDATE), not the deploy path.
 *
 * The table is the init migration's own CREATE TABLE, extracted rather than retyped, so
 * the column type under test is the one in the chain.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = resolve(__dirname, '../../../prisma/migrations');
const init = readFileSync(resolve(MIGRATIONS, '00000000000000_init/migration.sql'), 'utf8');
const createTaxRate = /CREATE TABLE "TaxRate" \([\s\S]*?\n\);/.exec(init)?.[0];
const check = readFileSync(resolve(MIGRATIONS, '20261216180000_taxrate_rate_fraction_check/migration.sql'), 'utf8');

async function db(withBadRowBefore = false) {
  const pg = new PGlite();
  await pg.exec(createTaxRate!);
  if (withBadRowBefore) await insert(pg, 'preexisting', 15);
  await pg.exec(check);
  return pg;
}
const insert = (pg: PGlite, id: string, rate: number | string) =>
  pg.query(
    `INSERT INTO "TaxRate" (id, "tenantId", "zoneId", name, code, rate, "updatedAt")
     VALUES ($1, 't', 'z', 'n', 'c', $2::float8, now())`,
    [id, rate]
  );

describe('"TaxRate".rate CHECK', () => {
  it('found the init CREATE TABLE', () => expect(createTaxRate).toBeTruthy());

  it('accepts 0, 0.15 and 1', async () => {
    const pg = await db();
    for (const [i, r] of [0, 0.15, 1].entries()) await insert(pg, `ok${i}`, r);
    expect((await pg.query('SELECT count(*)::int AS n FROM "TaxRate"')).rows[0]).toEqual({ n: 3 });
  });

  it('refuses 15, 1.01, -0.1 and NaN, naming the constraint', async () => {
    const pg = await db();
    for (const bad of [15, 1.01, -0.1, 'NaN']) {
      await expect(insert(pg, `bad${bad}`, bad), `rate ${bad}`).rejects.toThrow(/TaxRate_rate_fraction_check/);
    }
    expect((await pg.query('SELECT count(*)::int AS n FROM "TaxRate"')).rows[0]).toEqual({ n: 0 });
  });

  it('refuses an UPDATE to a percent value too', async () => {
    const pg = await db();
    await insert(pg, 'a', 0.15);
    await expect(pg.query(`UPDATE "TaxRate" SET rate = 15 WHERE id = 'a'`)).rejects.toThrow(/TaxRate_rate_fraction_check/);
  });

  it('NOT VALID: a row written before the migration does not fail it, and VALIDATE then names the problem', async () => {
    const pg = await db(true);
    expect((await pg.query('SELECT count(*)::int AS n FROM "TaxRate"')).rows[0]).toEqual({ n: 1 });
    await expect(pg.exec(`ALTER TABLE "TaxRate" VALIDATE CONSTRAINT "TaxRate_rate_fraction_check"`)).rejects.toThrow(
      /TaxRate_rate_fraction_check/
    );
    await pg.query(`UPDATE "TaxRate" SET rate = 0.15`);
    await pg.exec(`ALTER TABLE "TaxRate" VALIDATE CONSTRAINT "TaxRate_rate_fraction_check"`);
  });
});
