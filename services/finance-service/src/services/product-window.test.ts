import { it,expect } from 'vitest';
import { productAvailability } from './product-window.js';

it('includes both UTC boundaries and rejects impossible or reversed dates',()=>{
  const fields={salesStart:'2028-02-29',salesEnd:'2028-03-01'};
  expect(productAvailability(fields,'2028-02-28')).toContain('begin');
  expect(productAvailability(fields,'2028-02-29')).toBeNull();
  expect(productAvailability(fields,'2028-03-01')).toBeNull();
  expect(productAvailability(fields,'2028-03-02')).toContain('ended');
  expect(()=>productAvailability({salesStart:'2027-02-29'})).toThrow();
  expect(()=>productAvailability({...fields,salesEnd:'2027-01-01'})).toThrow();
  expect(productAvailability({})).toBeNull();
});
