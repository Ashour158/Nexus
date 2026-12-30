import { expect, it } from 'vitest';
import { breakdown } from './breakdown';

it('uses the underlying record counts for saved summaries', () => {
  const result = breakdown([{status:'Open',count:'14'},{status:'Won',count:20}], 'status', 'status');
  expect(result?.total).toBe(34);
  expect(result?.top).toEqual([['Won',20],['Open',14]]);
  expect(result?.counts.get('Won')).toBe(20);
});
it('includes the entire page in the denominator, even for the top ten', () => {
  const result = breakdown(Array.from({length:12}, (_, i) => ({owner:i, count:8})), 'owner');
  expect(result?.top).toHaveLength(10);
  expect(result?.total).toBe(12);
});
it('never substitutes a false count for a missing or damaged measure', () => {
  for (const count of [null, undefined, -1, 2.5, ' ', '1e2', Number.MAX_SAFE_INTEGER+1]) {
    expect(breakdown([{stage:'Won',count}], 'stage', 'stage')).toBeNull();
  }
});
