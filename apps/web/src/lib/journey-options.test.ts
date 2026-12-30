import { expect, it } from 'vitest';
import { journeyOptions } from './journey-options';

const rows = Array.from({length:201}, (_,i) => ({id:String(i), name:'Asset '+(i+1)}));
it('finds campaign and journey choices past the first hundred',async()=>{
  const options = await journeyOptions(async page => rows.slice((page-1)*100,page*100));
  expect(options[100].name).toBe('Asset 101');
  expect(options).toEqual(rows);
});
it('rejects repeated pages instead of showing incomplete choices',async()=>{
  await expect(journeyOptions(async()=>rows.slice(0,100))).rejects.toThrow('changed');
});
