import { movement, type InspectedDeal } from './movement';

function mills(value: InspectedDeal['amount']) {
  if (value == null || !/^-?\d{1,16}(?:\.\d{1,3})?$/.test(String(value))) return null;
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(3, '0'));
}

// Changes in open pipeline, not invoiced value. Only currently visible deals
// with two observations under the same owner and currency are comparable.
export function bridge(rows: InspectedDeal[], currency: string) {
  let opening = 0n, closing = 0n;
  const kinds = rows.map<'unknown' | 'transfer' | 'reopened' | 'closed' | 'won' | 'lost' | 'increase' | 'decrease' | 'flat'>(row => {
    const prior = row.baseline;
    if (!prior || row.ownerChanged == null) return 'unknown';
    if (row.ownerChanged) return 'transfer';
    const before = mills(prior.amount), after = mills(row.amount);
    if (!currency || currency !== row.currency || prior.currency !== currency ||
        before === null || after === null ||
        ![row.status, prior.status].every(s => s && ['WON','LOST','OPEN'].includes(s))) return 'unknown';
    if (prior.status === 'OPEN') opening += before;
    if (row.status === 'OPEN') closing += after;
    if (prior.status !== 'OPEN') return row.status === 'OPEN' ? 'reopened' : 'closed';
    if (row.status !== 'OPEN') return row.status === 'WON' ? 'won' : 'lost';
    return after > before ? 'increase' : after < before ? 'decrease' : 'flat';
  });
  return { opening, closing, delta: closing - opening, kinds };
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
