import { expect, it } from 'vitest';
import { bridge, explain } from './book';
import type { InspectedDeal } from './movement';

const base = { observedAt: '2026-12-14', amount: '100.125', currency: 'KWD', status: 'OPEN' };
const deal = { ...base, id: 'd', baseline: base, ownerChanged: false };
const scenario = (patch: Partial<InspectedDeal>) => ({ ...deal, ...patch });

it('reconciles open value without attributing transfers or gaps to sales growth', () => {
  const result = bridge([
    scenario({amount:'121.126'}), scenario({amount:'100.124'}),
    scenario({status:'WON', amount:'80'}), scenario({status:'LOST'}),
    scenario({ownerChanged:true, amount:'200'}), scenario({baseline:null}),
    scenario({amount:null}), scenario({currency:'USD'}), scenario({ownerChanged:undefined}),
    scenario({baseline:{...base,status:'LOST'}}),
  ], 'KWD');
  expect(result.opening).toBe(400500n);
  expect(result.closing).toBe(321375n);
  expect(result.kinds).toEqual(['increase','decrease','won','lost','transfer','unknown','unknown','unknown','unknown','reopened']);
  expect(result.delta).toBe(-79125n);
  expect(result.visible).toEqual({
    comparable: 321375n, transfer: 200000n, created: 0n, unknown: 200250n, unreadable: 1, total: 721625n,
  });
  expect(result.impacts.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n)).toBe(result.delta);
});

it('requires creation evidence and keeps new records out of the same-owner comparison', () => {
  const recent = scenario({baseline:null,createdAt:'2026-12-18',createdAfterWeek:true});
  const result = bridge([recent, {...recent,createdAt:undefined}, {...recent,createdAfterWeek:undefined}], 'KWD');
  expect(result.kinds).toEqual(['created','unknown','unknown']);
  expect(result.impacts).toEqual([null,null,null]);
  expect(result.visible).toMatchObject({ total: 300375n, created: 100125n, unknown: 200250n });
});

it('preserves large decimals and rejects masked fields', () => {
  expect(bridge([scenario({amount:'9999999999999999.999'})],'KWD').closing).toBe(9999999999999999999n);
  for(const amount of [undefined, '', '0.0001', 'x']) {
    expect(bridge([scenario({amount})],'KWD').kinds).toEqual(['unknown']);
  }
});

it('explains evidence only for active deals with readable fields', () => {
  const row = scenario({expectedCloseDate:'2026-12-19',stageEnteredAt:'2026-11-01',amount:'75'});
  expect(explain(row,'2026-12-20')).toEqual(['overdue','stalled','reduced']);
  expect(explain({...row,status:'WON'},'2026-12-20')).toEqual([]);
  expect(explain(scenario({amount:undefined}),'2026-12-20')).toEqual([]);
});
