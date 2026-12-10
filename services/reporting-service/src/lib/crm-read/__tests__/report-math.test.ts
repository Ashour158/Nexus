import { describe, expect, it } from 'vitest';
import { activityVolumeReport } from '../reports/activity-volume.js';
import { forecastReport } from '../reports/forecast.js';
import { pipelineValueReport } from '../reports/pipeline-value.js';
import { velocityReport } from '../reports/velocity.js';
import { winRateReport } from '../reports/win-rate.js';
import type { SalesReportParams } from '../types.js';
import { cannedExecutor } from './helpers.js';

const params: SalesReportParams = {
  tenantId: 'tenant_1',
  from: new Date('2026-10-01T00:00:00.000Z'),
  to: new Date('2026-12-01T00:00:00.000Z'),
  pipelineId: null,
  ownerId: null,
};

const section = (
  sections: Array<{ key: string; rows: Array<Record<string, unknown>> }>,
  key: string
) => {
  const found = sections.find((s) => s.key === key);
  if (!found) throw new Error(`missing section ${key}`);
  return found.rows;
};

describe('win-rate', () => {
  it('computes win rate from won and lost counts, not from a value ratio', async () => {
    const exec = cannedExecutor([
      {
        match: /win-rate\.summary/,
        rows: [{ wonDeals: 5, lostDeals: 3, wonValue: '5000.005', lostValue: '1200', avgWonDealSize: '1000.001' }],
      },
      {
        match: /win-rate\.by-stage/,
        rows: [{ group: 'Proposal', wonDeals: 5, lostDeals: 3, wonValue: '5000', lostValue: '1200', avgWonDealSize: '1000' }],
      },
      { match: /win-rate\.by-owner/, rows: [] },
      { match: /win-rate\.undated/, rows: [{ undatedDeals: 2, undatedValue: '400.4' }] },
    ]);

    const { sections } = await winRateReport.run(exec, params);
    const summary = section(sections, 'summary')[0];

    expect(summary).toMatchObject({
      wonDeals: 5,
      lostDeals: 3,
      decidedDeals: 8,
      winRatePct: 62.5,
      wonValue: 5000.01,
      avgWonDealSize: 1000,
    });
    expect(section(sections, 'byStage')[0]).toMatchObject({ group: 'Proposal', winRatePct: 62.5 });
    expect(section(sections, 'dataQuality')[0]).toMatchObject({ undatedDeals: 2, undatedValue: 400.4 });
  });

  it('reports 0 rather than NaN when nothing has closed', async () => {
    const exec = cannedExecutor([
      { match: /win-rate\.summary/, rows: [{ wonDeals: 0, lostDeals: 0 }] },
      { match: /win-rate\.undated/, rows: [] },
    ]);
    const { sections } = await winRateReport.run(exec, params);
    expect(section(sections, 'summary')[0]).toMatchObject({ decidedDeals: 0, winRatePct: 0 });
  });
});

describe('pipeline-value', () => {
  it('keeps pipeline and weighted pipeline separate and rounds money to 2dp', async () => {
    const exec = cannedExecutor([
      {
        match: /pipeline-value\.summary/,
        rows: [{ openDeals: 4, pipelineValue: '1234.565', weightedValue: '617.2825', avgDealSize: '308.6412', avgAgeDays: '17.45', rottenDeals: 1 }],
      },
      {
        match: /pipeline-value\.by-stage/,
        rows: [{ pipeline: 'Sales', stage: 'Proposal', stageOrder: 2, openDeals: 4, pipelineValue: '1234.56', weightedValue: '617.28', avgDealSize: '308.64', avgAgeDays: '17.45', rottenDeals: 1 }],
      },
      {
        match: /pipeline-value\.by-owner/,
        rows: [{ ownerId: 'u1', ownerName: 'Sam Reed', openDeals: 4, pipelineValue: '1234.56', weightedValue: '617.28', avgAgeDays: '17.45' }],
      },
    ]);

    const { sections } = await pipelineValueReport.run(exec, params);
    expect(section(sections, 'summary')[0]).toMatchObject({
      pipelineValue: 1234.57,
      weightedValue: 617.28,
      avgAgeDays: 17.5,
    });
    expect(section(sections, 'byStage')[0]).toMatchObject({ stage: 'Proposal', rottenDeals: 1 });
    expect(section(sections, 'byOwner')[0]).toMatchObject({ ownerName: 'Sam Reed' });
  });
});

describe('velocity', () => {
  it('carries the cycle percentiles through as numbers', async () => {
    const exec = cannedExecutor([
      { match: /velocity\.summary/, rows: [{ wonDeals: 2, wonValue: '900', avgCycleDays: '12.345', medianCycleDays: '11.5', p90CycleDays: '30.04' }] },
      { match: /velocity\.by-owner/, rows: [] },
      { match: /velocity\.aging/, rows: [{ stage: 'Proposal', stageOrder: 2, openDeals: 3, pipelineValue: '500', avgAgeDays: '40', age0to30: 1, age30to60: 1, age60to90: 1, age90plus: 0 }] },
    ]);
    const { sections } = await velocityReport.run(exec, params);
    expect(section(sections, 'summary')[0]).toMatchObject({
      avgCycleDays: 12.3,
      medianCycleDays: 11.5,
      p90CycleDays: 30,
    });
    expect(section(sections, 'aging')[0]).toMatchObject({ age0to30: 1, age90plus: 0 });
  });
});

describe('activity-volume', () => {
  it('computes the completion rate from counts', async () => {
    const exec = cannedExecutor([
      { match: /activity-volume\.by-week/, rows: [{ week: '2026-11-02', type: 'CALL', total: 10, completed: 6, planned: 3, cancelled: 1 }] },
      { match: /activity-volume\.by-owner/, rows: [{ ownerId: 'u1', ownerName: 'Sam Reed', total: 40, completed: 30, calls: 20, emails: 10, meetings: 5, dealsTouched: 7 }] },
      { match: /activity-volume\.summary/, rows: [{ total: 40, completed: 30, activeReps: 3, dealsTouched: 9 }] },
    ]);
    const { sections } = await activityVolumeReport.run(exec, params);
    expect(section(sections, 'summary')[0]).toMatchObject({
      total: 40,
      completed: 30,
      completionRatePct: 75,
      activeReps: 3,
    });
    expect(section(sections, 'byWeek')[0]).toMatchObject({ week: '2026-11-02', type: 'CALL' });
  });

  it('does not divide by zero when nothing was logged', async () => {
    const exec = cannedExecutor([{ match: /activity-volume\.summary/, rows: [{ total: 0, completed: 0 }] }]);
    const { sections } = await activityVolumeReport.run(exec, params);
    expect(section(sections, 'summary')[0]).toMatchObject({ completionRatePct: 0 });
  });
});

describe('forecast', () => {
  it('joins weighted forecast to actual won per month with Decimal, not float', async () => {
    const exec = cannedExecutor([
      {
        match: /forecast\.summary/,
        rows: [{ openDeals: 3, totalValue: '3000', weightedValue: '1500', commitValue: '1000', bestCaseValue: '500', pipelineValue: '1500' }],
      },
      {
        match: /forecast\.by-month/,
        rows: [
          { month: '2026-11', category: 'COMMIT', dealCount: 1, totalValue: '1000', weightedValue: '1000' },
          { month: '2026-11', category: 'PIPELINE', dealCount: 2, totalValue: '2000', weightedValue: '500.10' },
        ],
      },
      { match: /forecast\.actual-by-month/, rows: [{ month: '2026-11', wonDeals: 1, wonValue: '1000' }] },
      { match: /forecast\.by-owner/, rows: [] },
    ]);

    const { sections } = await forecastReport.run(exec, params);
    expect(section(sections, 'summary')[0]).toMatchObject({ weightedValue: 1500, commitValue: 1000 });
    expect(section(sections, 'coverage')[0]).toMatchObject({
      month: '2026-11',
      weightedForecast: 1500.1,
      wonActual: 1000,
      coveragePct: 150,
    });
  });

  it('leaves coverage at 0 for a month with no actuals instead of dividing by zero', async () => {
    const exec = cannedExecutor([
      { match: /forecast\.by-month/, rows: [{ month: '2027-01', category: 'PIPELINE', dealCount: 1, totalValue: '100', weightedValue: '50' }] },
      { match: /forecast\.actual-by-month/, rows: [] },
    ]);
    const { sections } = await forecastReport.run(exec, params);
    expect(section(sections, 'coverage')[0]).toMatchObject({ month: '2027-01', wonActual: 0, coveragePct: 0 });
  });
});
