import { describe, expect, it } from 'vitest';
import { buildWinLossReport, summarizeDeals } from '../canonical-deals.js';

describe('canonical deal outcome metrics', () => {
  const deals = [
    {
      id: 'open-terminal-stage',
      status: 'OPEN',
      stage: 'Closed Won',
      amount: 100,
      probability: 100,
      updatedAt: '2026-07-01T00:00:00.000Z',
    },
    {
      id: 'won-nonterminal-stage',
      status: 'WON',
      stage: 'Proposal',
      amount: 200,
      probability: 50,
      wonAt: '2026-07-02T00:00:00.000Z',
    },
    {
      id: 'lost',
      status: 'LOST',
      stage: 'Negotiation',
      amount: 300,
      lostReason: 'Price',
      lostAt: '2026-07-03T00:00:00.000Z',
    },
  ];

  it('uses status only and never counts open pipeline as revenue', () => {
    expect(summarizeDeals(deals)).toMatchObject({
      totalDeals: 3,
      openDeals: 1,
      wonDeals: 1,
      lostDeals: 1,
      wonAmount: 200,
      lostAmount: 300,
      pipelineValue: 100,
      weightedPipeline: 100,
      totalRevenue: 200,
      winRatePct: 50,
    });
  });

  it('weights eligible deals by stage, preserving zero, and keeps dormant and omitted inventory out', () => {
    const open = { status: 'OPEN', amount: 5000, probability: 40, forecastCategory: 'PIPELINE' };
    expect(summarizeDeals([
      { ...open, id: 'eligible', amount: 1000, stageProbability: 10 },
      { ...open, id: 'zero', stageProbability: 0 },
      { ...open, id: 'omitted', forecastCategory: 'OMITTED' },
      { ...open, id: 'bad', forecastCategory: 'CLOSED' },
      { ...open, id: 'dormant', status: 'DORMANT' },
    ])).toMatchObject({ openDeals: 2, pipelineValue: 6000, weightedPipeline: 100, wonAmount: 0 });
  });

  it('uses the same canonical counts in win/loss', () => {
    const report = buildWinLossReport(
      deals,
      new Date('2026-07-01T00:00:00.000Z'),
      new Date('2026-07-31T23:59:59.999Z')
    );
    expect(report.summary).toMatchObject({
      totalDeals: 2,
      openDeals: 1,
      wonDeals: 1,
      lostDeals: 1,
      winRatePct: 50,
      wonAmount: 200,
      lostAmount: 300,
    });
    expect(report.lostReasons).toEqual([{ reason: 'Price', count: 1 }]);
  });
});
