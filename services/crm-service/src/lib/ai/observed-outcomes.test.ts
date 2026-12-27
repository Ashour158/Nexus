import { expect, it } from 'vitest';
import { observedDealOutcomes } from './observed-outcomes.js';

const asOf = new Date('2026-12-27T12:00:00Z');
const daysAgo = (days: number) => new Date(asOf.getTime() - days * 86_400_000);

function outcomes(days: number, version: number | null, sample = 20) {
  return Array.from({ length: sample }, (_, index) => {
    const won = index % 2 === 0;
    const p = days > 45 ? (won ? 0.75 : 0.25) : (won ? 0.25 : 0.75);
    return {
      createdAt: daysAgo(days + 3), actualCloseDate: daysAgo(days), aiScoredAt: daysAgo(days + 1),
      aiInsights: { probability: p, modelVersion: version, lowData: version === null },
      aiWinProbability: p, status: won ? 'WON' : 'LOST',
    };
  });
}

it('compares equal closure windows for a single version and rejects post-close evidence', () => {
  const past = outcomes(90, 1);
  const recent = outcomes(45, 1);
  const report = observedDealOutcomes([
    ...past, ...recent, ...outcomes(91, 1), ...outcomes(-1, 1),
    { ...recent[0]!, aiScoredAt: daysAgo(45) }, { ...recent[0]!, aiWinProbability: 1 },
  ], asOf);
  expect(report.comparison.split).toBe(daysAgo(45).toISOString());
  expect(report.excluded).toEqual({ timing: 41, evidence: 1 });
  expect(report.cohorts).toMatchObject([{ modelVersion: 1, sample: 40, drift: {
    status: 'measured', previous: { sample: 20, brier: 0.0625 }, recent: { sample: 20, brier: 0.5625 },
    brierChange: 0.5, winRateChange: 0, predictionChange: 0,
  } }]);
});

it('does not combine versions, default estimates or one-sided outcomes for sufficiency', () => {
  const report = observedDealOutcomes([
    ...outcomes(70, 1), ...outcomes(30, 1, 19),
    ...outcomes(70, 2).map(row => ({ ...row, status: 'WON' })), ...outcomes(30, 2),
    ...outcomes(70, null), ...outcomes(30, null),
  ], asOf);
  expect(report.cohorts.map(row => row.drift)).toEqual([
    { status: 'insufficient', previousSample: 20, recentSample: 19 },
    { status: 'insufficient', previousSample: 20, recentSample: 20 },
    null,
  ]);
});

it('withholds comparisons for capped sets even with apparently sufficient data', () => {
  const report = observedDealOutcomes([...outcomes(80, 2), ...outcomes(0, 2)], asOf, true);
  expect(report.cohorts[0]?.drift).toEqual({ status: 'limited', previousSample: 20, recentSample: 20 });
});
