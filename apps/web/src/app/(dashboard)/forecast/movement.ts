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
  let predicted = 0, won = 0, count = 0, excluded = 0;
  for (const deal of rows) {
    const prev = deal.baseline;
    if (!currency || prev?.status !== 'OPEN' || prev.currency !== currency ||
        !prev.expectedCloseDate || prev.expectedCloseDate.slice(0, 10) >= today) continue;
    if (deal.currency !== currency || !['OPEN','WON','LOST'].includes(deal.status ?? '') ||
        prev.amount == null || !Number.isFinite(Number(prev.amount)) ||
        prev.probability == null || !(prev.probability >= 0 && prev.probability <= 100) ||
        (deal.status === 'WON' && (!deal.actualCloseDate || deal.amount == null || !Number.isFinite(Number(deal.amount))))) {
      excluded++;
      continue;
    }
    count++;
    predicted += Math.round(Number(prev.amount) * 1000) * prev.probability;
    if (deal.status === 'WON' && deal.actualCloseDate!.slice(0, 10) < today)
      won += Math.round(Number(deal.amount) * 1000);
  }
  return { count, excluded, predicted: predicted / 100000, won: won / 1000 };
}
