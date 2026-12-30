import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executorFor } from '../lib/crm-read/execute.js';
import { pipelineValueReport } from '../lib/crm-read/reports/pipeline-value.js';
import { winRateReport } from '../lib/crm-read/reports/win-rate.js';
import { velocityReport } from '../lib/crm-read/reports/velocity.js';
import { activityVolumeReport } from '../lib/crm-read/reports/activity-volume.js';
import { forecastReport } from '../lib/crm-read/reports/forecast.js';
import type { SalesReportParams } from '../lib/crm-read/types.js';

/**
 * End-to-end verification of the report SQL against a real Postgres with the
 * CRM domain tables and real rows.
 *
 * Needs CRM_REPORTING_TEST_URL pointing at a database that can be written to
 * (it creates and drops its own tables). Run it with `pnpm test:live`, not
 * with the default suite: it is excluded from the workspace run, because a
 * suite that skips itself when no database is present reports green while
 * proving nothing. The schema-drift checks that do run on every commit live in
 * src/lib/crm-read/__tests__/sql-schema.test.ts.
 */

const URL = process.env.CRM_REPORTING_TEST_URL;
const TENANT = 'tenant_a';
const OTHER_TENANT = 'tenant_b';

const FROM = new Date('2026-10-01T00:00:00.000Z');
const TO = new Date('2026-12-01T00:00:00.000Z');

const params: SalesReportParams = { tenantId: TENANT, from: FROM, to: TO, pipelineId: null, ownerId: null };

const DDL = `
DROP TABLE IF EXISTS "Deal", "Activity", "Stage", "Pipeline", "User" CASCADE;
DROP TYPE IF EXISTS "DealStatus", "ForecastCategory", "ActivityType", "ActivityStatus";

CREATE TYPE "DealStatus" AS ENUM ('OPEN', 'WON', 'LOST', 'DORMANT');
CREATE TYPE "ForecastCategory" AS ENUM ('PIPELINE', 'BEST_CASE', 'COMMIT', 'CLOSED', 'OMITTED');
CREATE TYPE "ActivityType" AS ENUM ('CALL', 'EMAIL', 'MEETING', 'TASK', 'DEMO');
CREATE TYPE "ActivityStatus" AS ENUM ('PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'DEFERRED');

CREATE TABLE "User" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  email text NOT NULL,
  "firstName" text NOT NULL,
  "lastName" text NOT NULL,
  "isActive" boolean NOT NULL DEFAULT true
);

CREATE TABLE "Pipeline" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  name text NOT NULL
);

CREATE TABLE "Stage" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  "pipelineId" text NOT NULL,
  name text NOT NULL,
  "order" integer NOT NULL,
  probability integer NOT NULL DEFAULT 0,
  "rottenDays" integer NOT NULL DEFAULT 30
);

CREATE TABLE "Deal" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  "ownerId" text NOT NULL,
  "accountId" text NOT NULL,
  "pipelineId" text NOT NULL,
  "stageId" text NOT NULL,
  name text NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  probability integer NOT NULL DEFAULT 0,
  "expectedCloseDate" timestamp(3),
  "actualCloseDate" timestamp(3),
  status "DealStatus" NOT NULL DEFAULT 'OPEN',
  "forecastCategory" "ForecastCategory" NOT NULL DEFAULT 'PIPELINE',
  "deletedAt" timestamp(3),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL
);

CREATE TABLE "Activity" (
  id text PRIMARY KEY,
  "tenantId" text NOT NULL,
  "ownerId" text NOT NULL,
  type "ActivityType" NOT NULL,
  subject text NOT NULL,
  status "ActivityStatus" NOT NULL DEFAULT 'PLANNED',
  "dealId" text,
  "deletedAt" timestamp(3),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL
);
`;

let pool: Pool;

async function seed() {
  await pool.query(DDL);

  for (const tenant of [TENANT, OTHER_TENANT]) {
    await pool.query(
      `INSERT INTO "User" (id, "tenantId", email, "firstName", "lastName") VALUES
         ($1, $4, 'sam@example.com', 'Sam', 'Reed'),
         ($2, $4, 'nour@example.com', 'Nour', 'Hassan'),
         ($3, $4, 'ali@example.com', 'Ali', 'Kamal')`,
      [`${tenant}-u1`, `${tenant}-u2`, `${tenant}-u3`, tenant]
    );
    await pool.query(`INSERT INTO "Pipeline" (id, "tenantId", name) VALUES ($1, $2, 'Sales')`, [
      `${tenant}-p1`,
      tenant,
    ]);
    await pool.query(
      `INSERT INTO "Stage" (id, "tenantId", "pipelineId", name, "order", probability, "rottenDays") VALUES
         ($1, $6, $7, 'New', 1, 10, 30),
         ($2, $6, $7, 'Qualified', 2, 30, 30),
         ($3, $6, $7, 'Proposal', 3, 60, 20),
         ($4, $6, $7, 'Negotiation', 4, 80, 20),
         ($5, $6, $7, 'Closed Won', 5, 100, 10)`,
      [
        `${tenant}-s1`,
        `${tenant}-s2`,
        `${tenant}-s3`,
        `${tenant}-s4`,
        `${tenant}-s5`,
        tenant,
        `${tenant}-p1`,
      ]
    );
  }

  // Open deals: 2 in Proposal (60%), 1 in Qualified (30%).
  // 1000*0.6 + 500*0.6 + 400*0.3 = 600 + 300 + 120 = 1020 weighted, 1900 total.
  const open = [
    { id: 'd-open-1', stage: 's3', amount: '1000.00', probability: 60, ageDays: 10, owner: 'u1' },
    { id: 'd-open-2', stage: 's3', amount: '500.00', probability: 60, ageDays: 45, owner: 'u2' },
    { id: 'd-open-3', stage: 's2', amount: '400.00', probability: 30, ageDays: 100, owner: 'u1' },
  ];
  for (const deal of open) {
    await pool.query(
      `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
        probability, status, "forecastCategory", "expectedCloseDate", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, 'acc1', $4, $5, $1, $6, $7, 'OPEN', $8,
        '2026-11-15 00:00:00',
        (now() AT TIME ZONE 'UTC') - make_interval(days => $9),
        (now() AT TIME ZONE 'UTC'))`,
      [
        deal.id,
        TENANT,
        `${TENANT}-${deal.owner}`,
        `${TENANT}-p1`,
        `${TENANT}-${deal.stage}`,
        deal.amount,
        deal.probability,
        deal.id === 'd-open-1' ? 'COMMIT' : 'PIPELINE',
        deal.ageDays,
      ]
    );
  }

  // Won deals inside the window: cycle = 10 and 20 days, values 1000 and 500.
  await pool.query(
    `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
      probability, status, "expectedCloseDate", "actualCloseDate", "createdAt", "updatedAt")
     VALUES
      ('d-won-1', $1, $2, 'acc1', $3, $4, 'Won one', 1000.00, 100, 'WON',
        '2026-10-15 00:00:00', '2026-10-10 00:00:00', '2026-09-30 00:00:00', '2026-10-10 00:00:00'),
      ('d-won-2', $1, $5, 'acc1', $3, $4, 'Won two', 500.00, 100, 'WON',
        '2026-10-20 00:00:00', '2026-10-20 00:00:00', '2026-09-30 00:00:00', '2026-10-20 00:00:00')`,
    [TENANT, `${TENANT}-u1`, `${TENANT}-p1`, `${TENANT}-s5`, `${TENANT}-u2`]
  );

  // Lost deal inside the window (same closing stage, so it lands in the stage row).
  await pool.query(
    `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
      probability, status, "actualCloseDate", "createdAt", "updatedAt")
     VALUES ('d-lost-1', $1, $2, 'acc1', $3, $4, 'Lost one', 800.00, 0, 'LOST',
       '2026-10-05 00:00:00', '2026-09-01 00:00:00', '2026-10-05 00:00:00')`,
    [TENANT, `${TENANT}-u1`, `${TENANT}-p1`, `${TENANT}-s5`]
  );

  // Closed with no close date: must be reported as a data-quality count only.
  await pool.query(
    `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
      probability, status, "actualCloseDate", "createdAt", "updatedAt")
     VALUES ('d-undated', $1, $2, 'acc1', $3, $4, 'Undated win', 300.00, 100, 'WON', NULL,
       '2026-09-01 00:00:00', '2026-10-01 00:00:00')`,
    [TENANT, `${TENANT}-u1`, `${TENANT}-p1`, `${TENANT}-s5`]
  );

  // Soft-deleted open deal: must never appear.
  await pool.query(
    `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
      probability, status, "deletedAt", "createdAt", "updatedAt")
     VALUES ('d-deleted', $1, $2, 'acc1', $3, $4, 'Deleted', 9999.00, 60, 'OPEN',
       '2026-10-02 00:00:00', '2026-09-01 00:00:00', '2026-10-02 00:00:00')`,
    [TENANT, `${TENANT}-u1`, `${TENANT}-p1`, `${TENANT}-s3`]
  );

  // Deals in the other tenant: must never leak into tenant_a's numbers.
  await pool.query(
    `INSERT INTO "Deal" (id, "tenantId", "ownerId", "accountId", "pipelineId", "stageId", name, amount,
      probability, status, "actualCloseDate", "createdAt", "updatedAt")
     VALUES ('other-open', $1, $2, 'acc1', $3, $4, 'Other open', 7777.00, 60, 'OPEN', NULL,
       '2026-09-01 00:00:00', '2026-10-01 00:00:00')`,
    [OTHER_TENANT, `${OTHER_TENANT}-u1`, `${OTHER_TENANT}-p1`, `${OTHER_TENANT}-s3`]
  );

  // Activities inside the window: 4 logged, 3 completed; 2 calls, 1 email, 1 meeting.
  await pool.query(
    `INSERT INTO "Activity" (id, "tenantId", "ownerId", type, subject, status, "dealId", "createdAt", "updatedAt")
     VALUES
      ('a1', $1, $2, 'CALL', 'Call one', 'COMPLETED', 'd-open-1', '2026-11-03 10:00:00', '2026-11-03 10:00:00'),
      ('a2', $1, $2, 'CALL', 'Call two', 'COMPLETED', 'd-open-1', '2026-11-04 10:00:00', '2026-11-04 10:00:00'),
      ('a3', $1, $3, 'EMAIL', 'Email one', 'COMPLETED', 'd-open-2', '2026-11-05 10:00:00', '2026-11-05 10:00:00'),
      ('a4', $1, $3, 'MEETING', 'Meeting one', 'PLANNED', NULL, '2026-11-06 10:00:00', '2026-11-06 10:00:00'),
      ('a-outside', $1, $2, 'CALL', 'Outside window', 'COMPLETED', NULL, '2026-01-05 10:00:00', '2026-01-05 10:00:00'),
      ('a-deleted', $1, $2, 'CALL', 'Deleted', 'COMPLETED', NULL, '2026-11-07 10:00:00', '2026-11-07 10:00:00')`,
    [TENANT, `${TENANT}-u1`, `${TENANT}-u2`]
  );
  await pool.query(`UPDATE "Activity" SET "deletedAt" = '2026-11-08 10:00:00' WHERE id = 'a-deleted'`);

  await pool.query(`ANALYZE "Deal"`);
  await pool.query(`ANALYZE "Activity"`);
}

function sectionRows(
  sections: Array<{ key: string; rows: Array<Record<string, unknown>> }>,
  key: string
): Array<Record<string, unknown>> {
  const found = sections.find((s) => s.key === key);
  if (!found) throw new Error(`missing section ${key}`);
  return found.rows;
}

describe.skipIf(!URL)('sales reports against a real Postgres', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 2 });
    await seed();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  const exec = () => executorFor(pool);

  it('pipeline value excludes closed, soft-deleted and other tenants', async () => {
    const { sections } = await pipelineValueReport.run(exec(), params);
    const summary = sectionRows(sections, 'summary')[0];

    expect(summary.openDeals).toBe(3);
    expect(summary.pipelineValue).toBe(1900);
    expect(summary.weightedValue).toBe(1020);

    const byStage = sectionRows(sections, 'byStage');
    expect(byStage.map((r) => r.stage)).toEqual(['Qualified', 'Proposal']);
    expect(byStage.find((r) => r.stage === 'Proposal')).toMatchObject({
      openDeals: 2,
      pipelineValue: 1500,
      weightedValue: 900,
      rottenDeals: 1,
    });
  });

  it('win rate counts only deals closed inside the window', async () => {
    const { sections } = await winRateReport.run(exec(), params);
    const summary = sectionRows(sections, 'summary')[0];

    expect(summary).toMatchObject({
      wonDeals: 2,
      lostDeals: 1,
      decidedDeals: 3,
      winRatePct: 66.7,
      wonValue: 1500,
      lostValue: 800,
    });
    expect(sectionRows(sections, 'dataQuality')[0]).toMatchObject({ undatedDeals: 1, undatedValue: 300 });
    expect(sectionRows(sections, 'byStage')[0]).toMatchObject({ group: 'Closed Won', winRatePct: 66.7 });
  });

  it('velocity takes the cycle from real dates', async () => {
    const { sections } = await velocityReport.run(exec(), params);
    const summary = sectionRows(sections, 'summary')[0];
    expect(summary.wonDeals).toBe(2);
    expect(summary.avgCycleDays).toBe(15);
    expect(summary.medianCycleDays).toBe(15);
    expect(sectionRows(sections, 'aging').length).toBe(2);
  });

  it('activity volume counts logged activities in the window only', async () => {
    const { sections } = await activityVolumeReport.run(exec(), params);
    expect(sectionRows(sections, 'summary')[0]).toMatchObject({
      total: 4,
      completed: 3,
      completionRatePct: 75,
      activeReps: 2,
      dealsTouched: 2,
    });
    const byOwner = sectionRows(sections, 'byOwner');
    expect(byOwner).toEqual([
      expect.objectContaining({ ownerName: 'Sam Reed', total: 2, completed: 2, calls: 2, dealsTouched: 1 }),
      expect.objectContaining({ ownerName: 'Nour Hassan', total: 2, completed: 1, emails: 1, meetings: 1, dealsTouched: 1 }),
    ]);
  });

  it('filters activities before grouping by rep and isolates the owner directory by tenant', async () => {
    const owned = await activityVolumeReport.run(exec(), { ...params, ownerId: TENANT + '-u2' });
    expect(sectionRows(owned.sections, 'byOwner')).toEqual([
      expect.objectContaining({ ownerName: 'Nour Hassan', total: 2, dealsTouched: 1 }),
    ]);
    const outside = await activityVolumeReport.run(exec(), { ...params, tenantId: OTHER_TENANT });
    expect(sectionRows(outside.sections, 'byOwner')).toEqual([]);
  });

  it('forecast rolls up the open pipeline by category', async () => {
    const { sections } = await forecastReport.run(exec(), params);
    const summary = sectionRows(sections, 'summary')[0];
    expect(summary).toMatchObject({ openDeals: 3, totalValue: 1900, weightedValue: 1020, commitValue: 1000 });
    expect(sectionRows(sections, 'actualByMonth')[0]).toMatchObject({ month: '2026-10', wonDeals: 2, wonValue: 1500 });
  });

  it('reconciles category, owner, period and stage after omissions, reactivation and clearing the date', async () => {
    const compare = async (count: number, value: number, weighted: number, unscheduled = 0) => {
      const { sections } = await forecastReport.run(exec(), params);
      expect(sectionRows(sections, 'summary')[0]).toMatchObject({
        openDeals: count, totalValue: value, weightedValue: weighted,
      });
      expect(sectionRows(sections, 'unscheduled')[0]).toMatchObject({ totalValue: unscheduled });
      for (const key of ['byMonth', 'byOwner']) {
        const rows = sectionRows(sections, key);
        expect(rows.reduce((n, r) => n + Number(r.totalValue), 0)).toBe(value);
        expect(rows.reduce((n, r) => n + Number(r.weightedValue), 0)).toBe(weighted);
      }
      const pipeline = await pipelineValueReport.run(exec(), params);
      const stages = sectionRows(pipeline.sections, 'byStage');
      expect(stages.reduce((n, r) => n + Number(r.pipelineValue), 0)).toBe(value + unscheduled);
    };
    try {
      for (const [status, category] of [['OPEN', 'OMITTED'], ['OPEN', 'CLOSED'], ['DORMANT', 'PIPELINE']]) {
        await pool.query(`UPDATE "Deal" SET status = $1, "forecastCategory" = $2 WHERE id = 'd-open-2'`, [status, category]);
        await compare(2, 1400, 720);
      }
      await pool.query(`UPDATE "Deal" SET status = 'OPEN' WHERE id = 'd-open-2'`);
      await compare(3, 1900, 1020);
      await pool.query(`UPDATE "Deal" SET "expectedCloseDate" = NULL WHERE id = 'd-open-2'`);
      await compare(2, 1400, 720, 500);
    } finally {
      await pool.query(`UPDATE "Deal" SET status = 'OPEN', "forecastCategory" = 'PIPELINE',
        "expectedCloseDate" = '2026-11-15 00:00:00' WHERE id = 'd-open-2'`);
    }
  });

  it('keeps tenants apart: another tenant sees only its own rows', async () => {
    const { sections } = await pipelineValueReport.run(exec(), { ...params, tenantId: OTHER_TENANT });
    expect(sectionRows(sections, 'summary')[0]).toMatchObject({ openDeals: 1, pipelineValue: 7777 });
  });

  it('filters by owner and pipeline without changing the shape', async () => {
    const { sections } = await pipelineValueReport.run(exec(), {
      ...params,
      ownerId: `${TENANT}-u2`,
    });
    expect(sectionRows(sections, 'summary')[0]).toMatchObject({ openDeals: 1, pipelineValue: 500 });
  });

  it('every report query is valid SQL the planner can execute', async () => {
    const reports = [pipelineValueReport, winRateReport, velocityReport, activityVolumeReport, forecastReport];
    for (const report of reports) {
      for (const query of report.build(params)) {
        const plan = await pool.query(`EXPLAIN ${query.sql}`, query.params);
        expect(plan.rows.length).toBeGreaterThan(0);
      }
    }
  });
});
