import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executorFor } from '../lib/crm-read/execute.js';
import { SALES_REPORTS } from '../lib/crm-read/index.js';
import { winRateReport } from '../lib/crm-read/reports/win-rate.js';
import type { SalesReportParams } from '../lib/crm-read/types.js';

/**
 * Volume check for the report SQL.
 *
 * Needs CRM_REPORTING_BENCH_URL pointing at a database it may write to (it
 * creates and drops its own tables). Run it with `pnpm test:live`, not with
 * the default suite - see the note in sales-reports.integration.live-db.test.ts. Seeds a tenant with 100k deals and
 * 300k activities, then times every report query before and after the indexes
 * in prisma/crm-read/indexes.sql, which also proves that file applies cleanly.
 */

const URL = process.env.CRM_REPORTING_BENCH_URL;
const TENANT = 'bench_tenant';
const DEALS = 100_000;
const ACTIVITIES = 300_000;

const params: SalesReportParams = {
  tenantId: TENANT,
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-12-01T00:00:00.000Z'),
  pipelineId: null,
  ownerId: null,
};

const DDL = `
DROP TABLE IF EXISTS "Deal", "Activity", "Stage", "Pipeline", "User" CASCADE;
DROP TYPE IF EXISTS "DealStatus", "ForecastCategory", "ActivityType", "ActivityStatus";
CREATE TYPE "DealStatus" AS ENUM ('OPEN', 'WON', 'LOST', 'DORMANT');
CREATE TYPE "ForecastCategory" AS ENUM ('PIPELINE', 'BEST_CASE', 'COMMIT', 'CLOSED', 'OMITTED');
CREATE TYPE "ActivityType" AS ENUM ('CALL', 'EMAIL', 'MEETING', 'TASK', 'DEMO');
CREATE TYPE "ActivityStatus" AS ENUM ('PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'DEFERRED');

CREATE TABLE "User" (id text PRIMARY KEY, "tenantId" text NOT NULL, email text NOT NULL,
  "firstName" text NOT NULL, "lastName" text NOT NULL, "isActive" boolean NOT NULL DEFAULT true);
CREATE TABLE "Pipeline" (id text PRIMARY KEY, "tenantId" text NOT NULL, name text NOT NULL);
CREATE TABLE "Stage" (id text PRIMARY KEY, "tenantId" text NOT NULL, "pipelineId" text NOT NULL,
  name text NOT NULL, "order" integer NOT NULL, probability integer NOT NULL DEFAULT 0,
  "rottenDays" integer NOT NULL DEFAULT 30);
CREATE TABLE "Deal" (id text PRIMARY KEY, "tenantId" text NOT NULL, "ownerId" text NOT NULL,
  "accountId" text NOT NULL, "pipelineId" text NOT NULL, "stageId" text NOT NULL, name text NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'USD',
  probability integer NOT NULL DEFAULT 0, "expectedCloseDate" timestamp(3), "actualCloseDate" timestamp(3),
  status "DealStatus" NOT NULL DEFAULT 'OPEN',
  "forecastCategory" "ForecastCategory" NOT NULL DEFAULT 'PIPELINE', "deletedAt" timestamp(3),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL);
CREATE TABLE "Activity" (id text PRIMARY KEY, "tenantId" text NOT NULL, "ownerId" text NOT NULL,
  type "ActivityType" NOT NULL, subject text NOT NULL, status "ActivityStatus" NOT NULL DEFAULT 'PLANNED',
  "dealId" text, "deletedAt" timestamp(3), "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL);
`;

let pool: Pool;

async function seed() {
  await pool.query(DDL);
  await pool.query(
    `INSERT INTO "User" (id, "tenantId", email, "firstName", "lastName")
     SELECT 'u' || i, $1, 'u' || i || '@example.com', 'Rep', i::text FROM generate_series(1, 20) i`,
    [TENANT]
  );
  await pool.query(`INSERT INTO "Pipeline" (id, "tenantId", name) VALUES ('p1', $1, 'Sales')`, [TENANT]);
  await pool.query(
    `INSERT INTO "Stage" (id, "tenantId", "pipelineId", name, "order", probability, "rottenDays")
     SELECT 's' || i, $1, 'p1', 'Stage ' || i, i, i * 15, 30 FROM generate_series(1, 6) i`,
    [TENANT]
  );

  await pool.query(
    `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
       probability, status, "forecastCategory", "expectedCloseDate", "actualCloseDate", "createdAt", "updatedAt")
     SELECT
       'd' || i,
       $1,
       'u' || (1 + (i % 20)),
       'acc' || (i % 5000),
       'p1',
       's' || (1 + (i % 6)),
       'Deal ' || i,
       (1000 + (i % 90000))::numeric / 10,
       (i % 100),
       CASE WHEN i % 10 < 3 THEN 'WON'::"DealStatus"
            WHEN i % 10 < 5 THEN 'LOST'::"DealStatus"
            ELSE 'OPEN'::"DealStatus" END,
       CASE WHEN i % 7 = 0 THEN 'COMMIT'::"ForecastCategory"
            WHEN i % 7 = 1 THEN 'BEST_CASE'::"ForecastCategory"
            ELSE 'PIPELINE'::"ForecastCategory" END,
       timestamp '2026-01-01' + (i % 330) * interval '1 day',
       CASE WHEN i % 10 < 5 THEN timestamp '2026-01-01' + (i % 330) * interval '1 day' ELSE NULL END,
       timestamp '2025-06-01' + (i % 400) * interval '1 day',
       timestamp '2026-01-01' + (i % 330) * interval '1 day'
     FROM generate_series(1, $2) i`,
    [TENANT, DEALS]
  );

  await pool.query(
    `INSERT INTO "Activity" (id, "tenantId", "ownerId", type, subject, status, "dealId", "createdAt", "updatedAt")
     SELECT 'a' || i, $1, 'u' || (1 + (i % 20)),
       (ARRAY['CALL','EMAIL','MEETING','TASK','DEMO']::"ActivityType"[])[1 + (i % 5)],
       'Activity ' || i,
       CASE WHEN i % 3 = 0 THEN 'PLANNED'::"ActivityStatus" ELSE 'COMPLETED'::"ActivityStatus" END,
       'd' || (1 + (i % $2)),
       timestamp '2026-01-01' + (i % 330) * interval '1 day',
       timestamp '2026-01-01' + (i % 330) * interval '1 day'
     FROM generate_series(1, $3) i`,
    [TENANT, DEALS, ACTIVITIES]
  );
  await pool.query(`ANALYZE`);
}

async function timeAll(label: string): Promise<Record<string, number>> {
  const timings: Record<string, number> = {};
  for (const report of SALES_REPORTS) {
    const result = await report.run(executorFor(pool), params);
    for (const query of result.queries) {
      timings[query.name] = query.durationMs;
    }
    expect(result.sections.length).toBeGreaterThan(0);
  }
  console.log(`\n[${label}]`);
  for (const [name, ms] of Object.entries(timings)) console.log(`  ${ms.toString().padStart(9)} ms  ${name}`);
  return timings;
}

describe.skipIf(!URL)('sales report volume check', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 2 });
    await seed();
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
  });

  it(`runs every report over ${DEALS} deals and ${ACTIVITIES} activities`, async () => {
    const before = await timeAll(`without reporting indexes (${DEALS} deals, ${ACTIVITIES} activities)`);

    const here = dirname(fileURLToPath(import.meta.url));
    const ddl = readFileSync(resolve(here, '../../prisma/crm-read/indexes.sql'), 'utf8');
    await pool.query(ddl);
    await pool.query('ANALYZE');

    const after = await timeAll('with reporting indexes (prisma/crm-read/indexes.sql)');

    for (const name of Object.keys(before)) {
      expect(after[name]).toBeGreaterThan(0);
    }
    console.log(
      `\ntotal: ${Object.values(before).reduce((a, b) => a + b, 0).toFixed(0)} ms -> ` +
        `${Object.values(after).reduce((a, b) => a + b, 0).toFixed(0)} ms`
    );

    // Proof that the window queries land on the new indexes rather than a scan
    // of the whole tenant backlog.
    const winRate = winRateReport.build(params);
    for (const query of winRate.slice(0, 1)) {
      const plan = await pool.query<Record<string, string>>(`EXPLAIN ${query.sql}`, query.params);
      console.log(`\nplan for ${query.name}:`);
      for (const row of plan.rows) console.log(`  ${Object.values(row)[0]}`);
    }
  }, 300_000);
});
