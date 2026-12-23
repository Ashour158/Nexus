import { expect, it } from 'vitest';
import type { BiDashboard } from '@/lib/bi-types';
import { readDashboard } from './use-bi';

it('normalizes dashboard sharing and migrates implicit deal grain without changing explicit selections', () => {
  const dashboard = {isShared:true,widgets:[{spec:{dataset:'deals'}},{spec:{dataset:'deals',perRecord:false}},{spec:{dataset:'invoices'}}]};
  const result = readDashboard(dashboard as unknown as BiDashboard);
  expect(result.shared).toBe(true);
  expect(result.widgets.map(w=>w.spec.perRecord)).toEqual([true,false,undefined]);
  expect(dashboard.widgets[0]?.spec.perRecord).toBeUndefined();
});
