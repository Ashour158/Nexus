import { describe, expect, it } from 'vitest';
import { movement, backtest, type InspectedDeal } from './movement';

const today = '2026-12-20';
const baseline = { observedAt: '2026-12-14', currency: 'KWD', amount: '10.125', probability: 80,
  expectedCloseDate: '2026-12-18', stageId: 'first', status: 'OPEN' };
const deal: InspectedDeal = { ...baseline, id: 'A', baseline, stageId: 'second', expectedCloseDate: '2026-12-23' };

describe('weekly pipeline inspection', () => {
  it('grounds actions in actual dates, even without weekly history', () => {
    expect(movement(deal,today)).toEqual({ action:'slipped', changed:true, pushed:true });
    expect(movement({...deal, baseline:null},today)).toEqual({ action:'soon', changed:false, pushed:false });
    expect(movement({...deal, expectedCloseDate:null},today).action).toBe('undated');
    expect(movement({...deal, expectedCloseDate:undefined},today).action).toBeNull();
    expect(movement({...deal, expectedCloseDate:'2026-12-19'},today).action).toBe('overdue');
    expect(movement({...deal, status:'LOST'},today).action).toBeNull();
  });
  it('compares like currency with three decimals and excludes unobservable actuals', () => {
    const won = {...deal, status:'WON', actualCloseDate:'2026-12-19'};
    expect(backtest([won, deal, {...won,actualCloseDate:today}, {...won,amount:null},
      {...won, currency:'USD'}, {...won,baseline:null}, {...won,baseline:{...baseline,probability:undefined}},
      {...won,baseline:{...baseline,expectedCloseDate:today}}], 'KWD',today))
      .toMatchObject({ count:3, predicted:24300n, won:10125n, excluded:3, variance:-14175n,
        expectedRate:80, actualRate:100/3, meanError:6075n });
    expect(backtest([won], 'USD',today).count).toBe(0);
  });
  it('keeps offsetting errors visible and does not round large amounts through floating point', () => {
    const a = {...deal, baseline:{...baseline,amount:'9999999999999999.999',probability:50}};
    const result = backtest([a, {...a,id:'B',amount:a.baseline.amount,status:'WON',actualCloseDate:'2026-12-19'}], 'KWD',today);
    expect(result.predicted).toBe(9999999999999999999n);
    expect(result.variance).toBe(0n);
    expect(result.meanError).toBe(5000000000000000000n);
    expect(result.included).toEqual(new Set(['A','B']));
    expect(backtest([deal], 'USD',today).meanError).toBeNull();
  });
});
