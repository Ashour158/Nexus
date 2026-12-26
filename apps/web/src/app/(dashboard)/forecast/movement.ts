import { mills } from './money';

interface Observation {
  stageId?: string;
  status?: string;
  currency?: string;
  amount?: string | number | null;
  expectedCloseDate?: string | null;
  probability?: number;
}

export interface InspectedDeal extends Observation {
  id: string;
  name?: string;
  ownerId?: string;
  ownerChanged?: boolean;
  createdAfterWeek?: boolean;
  createdAt?: string;
  stageEnteredAt?: string | null;
  actualCloseDate?: string | null;
  baseline: (Observation & { observedAt: string }) | null;
}

export function movement(row: InspectedDeal, today: string) {
  const prev = row.baseline;
  const due = row.expectedCloseDate?.slice(0, 10);
  const original = prev?.expectedCloseDate?.slice(0, 10);
  const pushed = !!(original && due && due > original && prev?.status === 'OPEN');
  const changed = !!(row.stageId && prev?.stageId && row.stageId !== prev.stageId);
  const action: 'overdue' | 'slipped' | 'undated' | 'soon' | null = row.status !== 'OPEN' ? null
    : due && due < today ? 'overdue'
    : pushed ? 'slipped'
    : row.expectedCloseDate === null ? 'undated'
    : due && due <= new Date(Date.parse(today) + 7 * 86400000).toISOString().slice(0, 10) ? 'soon'
    : null;
  return { action, changed, pushed } as const;
}

// Backtest only deals that were open at capture and due before today.
// Measure bookings through yesterday, excluding any later wins.
export function backtest(rows: InspectedDeal[], currency: string, today: string) {
  let predicted = 0n, won = 0n, absoluteError = 0n, count = 0, excluded = 0;
  let probabilitySum = 0, wins = 0;
  const included = new Set<string>();
  for (const deal of rows) {
    const prev = deal.baseline;
    if (!currency || prev?.status !== 'OPEN' || prev.currency !== currency ||
        !prev.expectedCloseDate || prev.expectedCloseDate.slice(0, 10) >= today) continue;
    const prior = mills(prev.amount);
    const actual = mills(deal.amount);
    const probability = prev.probability;
    if (deal.currency !== currency || !['OPEN','WON','LOST'].includes(deal.status ?? '') ||
        prior === null || probability == null || !Number.isInteger(probability) ||
        probability < 0 || probability > 100 ||
        (deal.status === 'WON' && (!deal.actualCloseDate || actual === null))) {
      excluded++;
      continue;
    }
    const booked = deal.status === 'WON' && deal.actualCloseDate!.slice(0, 10) < today;
    const estimate = prior * BigInt(probability);
    const realized = booked ? actual! * 100n : 0n;
    included.add(deal.id);
    count++;
    if (booked) wins++;
    probabilitySum += probability;
    predicted += estimate;
    won += realized;
    absoluteError += realized > estimate ? realized - estimate : estimate - realized;
  }
  // Sum at five decimals before rounding to a thousandth for display.
  const rounded = (value: bigint) => value < 0n ? -((-value + 50n) / 100n) : (value + 50n) / 100n;
  return {
    count, excluded, included, predicted: rounded(predicted), won: rounded(won),
    variance: rounded(won - predicted),
    meanError: count ? rounded(absoluteError / BigInt(count)) : null,
    expectedRate: count ? probabilitySum / count : null,
    actualRate: count ? 100 * wins / count : null,
  };
}
