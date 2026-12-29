import { describe, expect, it } from 'vitest';
import { forecastPeriod,quotaWindow } from './forecast-period';

describe('forecast period keys', () => {
  it('carries the next commitment forward at the new year without overwriting December', () => {
    const dec = new Date('2026-12-31T23:59:59Z');
    const jan = new Date('2027-01-01T00:00:00Z');
    expect(forecastPeriod('this_quarter', dec)).toBe('2026-Q4');
    expect(forecastPeriod('next_quarter', dec)).toBe(forecastPeriod('this_quarter', jan));
    expect(forecastPeriod('this_month', jan)).toBe('2027-01');
    expect(forecastPeriod('this_year', jan)).toBe('2027');
  });
});


it('matches quota periods to the CRM UTC forecast calendar',()=>{
  const now=new Date('2027-04-01T00:00:00Z');
  expect(quotaWindow('2027-02','quarter',now)).toEqual({period:'2027-Q1',closed:true});
  expect(quotaWindow('2027-03','month',now)).toEqual({period:'2027-03',closed:true});
  expect(quotaWindow('2027-04','quarter',now)).toEqual({period:'2027-Q2',closed:false});
  expect(quotaWindow('2027-01','year',now)).toEqual({period:'2027',closed:false});
  expect(quotaWindow('2027-13','month',now)).toBeNull();
});
