import { it, expect } from 'vitest';
import { selectedImportRows } from './migration';

it('keeps original worksheet numbers when repeat imports skip more duplicates', () => {
  const file = { headers: ['Name'], rows: [['a'], ['b'], ['c'], ['bad1'], ['bad2']] };
  for (const blocked of [[2], [2,3,4]]) {
    const upload = selectedImportRows(file, new Set(blocked));
    expect(upload.rows.slice(-2)).toEqual([['bad1'],['bad2']]);
    expect([upload.rows.length, upload.rows.length + 1].map(upload.sourceLine)).toEqual([5,6]);
  }
});
