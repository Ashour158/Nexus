import { it, expect } from 'vitest';
import { movement, type Observation } from './weekly-history';

it('compares consecutive weekly close dates without inventing observations for a gap', () => {
  const row: Observation = {weekStart:'2027-01-11', observedAt:'2027-01-12', stageName:'Proposal',
    expectedCloseDate:'2027-02-01', amount:'100', currency:'USD'};
  const previous = {...row,weekStart:'2027-01-04',expectedCloseDate:'2027-01-15'};
  expect(movement(row,previous)).toBe('17 days later');
  expect(movement({...row,expectedCloseDate:'2027-01-10'},previous)).toBe('5 days earlier');
  expect(movement({...row,expectedCloseDate:null},previous)).toBe('Unavailable');
  expect(movement({...row,weekStart:'2027-01-18'},previous)).toBe('Missing week');
});
