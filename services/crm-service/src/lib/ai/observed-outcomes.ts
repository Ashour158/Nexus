type ObservedDeal = {
  aiScoredAt: Date | null;
  aiWinProbability: number | null;
  aiInsights: unknown;
  actualCloseDate: Date | null;
  createdAt: Date;
  status: string;
};

// Never infer a historical score from today's stage or latest edit time.
export function observedDealOutcomes(rows: ObservedDeal[], asOf: Date) {
  const cohorts = new Map<number | null, {
    sample: number; wins: number; probabilities: number; squaredError: number;
  }>();
  const excluded = { timing: 0, evidence: 0 };
  for (const row of rows) {
    const close = row.actualCloseDate?.getTime();
    const scored = row.aiScoredAt?.getTime();
    if (close == null || scored == null || !(row.createdAt.getTime() <= scored &&
        scored < close && close <= asOf.getTime()) || !['WON', 'LOST'].includes(row.status)) {
      excluded.timing++;
      continue;
    }
    const details = row.aiInsights as Record<string, unknown> | null;
    const p = row.aiWinProbability;
    const version = details?.modelVersion;
    const prior = version === null && details?.lowData === true;
    const trained = typeof version === 'number' && Number.isSafeInteger(version) && version > 0 && details?.lowData === false;
    if ((!prior && !trained) || p == null || !(p >= 0 && p <= 1) || details?.probability !== p) {
      excluded.evidence++;
      continue;
    }
    const modelVersion = typeof version === 'number' ? version : null;
    const cohort = cohorts.get(modelVersion) ?? { sample: 0, wins: 0, probabilities: 0, squaredError: 0 };
    const won = Number(row.status === 'WON');
    cohort.sample++;
    cohort.wins += won;
    cohort.probabilities += p;
    cohort.squaredError += (p - won) ** 2;
    cohorts.set(modelVersion, cohort);
  }
  return {
    asOf: asOf.toISOString(), reviewed: rows.length, excluded,
    cohorts: [...cohorts].map(([modelVersion, totals]) => ({
      modelVersion, sample: totals.sample, wins: totals.wins,
      predicted: totals.probabilities / totals.sample,
      observed: totals.wins / totals.sample,
      brier: totals.squaredError / totals.sample,
    })),
  };
}
