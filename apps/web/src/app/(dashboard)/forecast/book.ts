import { movement, type InspectedDeal } from './movement';
import { mills } from './money';

// Changes in open pipeline, not invoiced value. Only currently visible deals
// with two observations under the same owner and currency are comparable.
export function bridge(rows: InspectedDeal[], currency: string) {
  let opening = 0n, closing = 0n;
  const impacts: (bigint | null)[] = rows.map(() => null);
  const kinds = rows.map<'created' | 'unknown' | 'transfer' | 'reopened' | 'closed' | 'won' | 'lost' | 'increase' | 'decrease' | 'flat'>((row, i) => {
    const prior = row.baseline;
    // Show verifiable creations separately. There is no historical owner
    // to support adding them to the same-owner reconciliation.
    if (!prior && row.createdAfterWeek && row.createdAt) return 'created';
    if (!prior || row.ownerChanged == null) return 'unknown';
    if (row.ownerChanged) return 'transfer';
    const before = mills(prior.amount), after = mills(row.amount);
    if (!currency || currency !== row.currency || prior.currency !== currency ||
        before === null || after === null ||
        ![row.status, prior.status].every(s => s && ['WON','LOST','OPEN'].includes(s))) return 'unknown';
    if (prior.status === 'OPEN') opening += before;
    if (row.status === 'OPEN') closing += after;
    impacts[i] = (row.status === 'OPEN' ? after : 0n) - (prior.status === 'OPEN' ? before : 0n);
    if (prior.status !== 'OPEN') return row.status === 'OPEN' ? 'reopened' : 'closed';
    if (row.status !== 'OPEN') return row.status === 'WON' ? 'won' : 'lost';
    return after > before ? 'increase' : after < before ? 'decrease' : 'flat';
  });
  // Reconcile current visible open value separately from same-owner growth.
  const visible = { comparable: closing, created: 0n, transfer: 0n, unknown: 0n, unreadable: 0, total: closing };
  rows.forEach((row, i) => {
    const kind = kinds[i];
    if (kind !== 'created' && kind !== 'transfer' && kind !== 'unknown') return;
    if (row.status === 'WON' || row.status === 'LOST' || (row.currency && row.currency !== currency)) return;
    const value = mills(row.amount);
    if (!currency || !row.currency || row.status !== 'OPEN' || value === null) {
      visible.unreadable++;
      return;
    }
    visible[kind] += value;
    visible.total += value;
  });
  return { opening, closing, delta: closing - opening, kinds, impacts, visible };
}

export function explain(row: InspectedDeal, today: string) {
  if (row.status !== 'OPEN') return [];
  const { action } = movement(row, today);
  const reasons: string[] = action ? [action] : [];
  if (row.stageEnteredAt && Date.parse(today) - Date.parse(row.stageEnteredAt.slice(0,10)) >= 30 * 86400000)
    reasons.push('stalled');
  if (bridge([row], row.currency ?? '').kinds[0] === 'decrease') reasons.push('reduced');
  return reasons;
}
