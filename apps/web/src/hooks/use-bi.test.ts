import { expect, it } from 'vitest';
import type { BiDashboard } from '@/lib/bi-types';
import { readDashboard, widgetOrder } from './use-bi';

it('normalizes dashboard sharing and migrates implicit deal grain without changing explicit selections', () => {
  const dashboard = {isShared:true,widgets:[{spec:{dataset:'deals'}},{spec:{dataset:'deals',perRecord:false}},{spec:{dataset:'invoices'}}]};
  const result = readDashboard(dashboard as unknown as BiDashboard);
  expect(result.shared).toBe(true);
  expect(result.widgets.map(w=>w.spec.perRecord)).toEqual([true,false,undefined]);
  expect(dashboard.widgets[0]?.spec.perRecord).toBeUndefined();
});

it('restores saved widths separately from display order and sends versioned widget IDs', () => {
  const widgets = [
    { id: 'a', updatedAt: '2026-01-01T00:00:00Z', position: { w: 12 }, sortOrder: 1 },
    { id: 'b', updatedAt: '2026-02-01T00:00:00Z', position: {}, sortOrder: 0 },
  ];
  const result = readDashboard({ widgets } as unknown as BiDashboard);
  expect(result.widgets.map(w => w.id)).toEqual(['b', 'a']);
  expect(result.widgets[1]?.position).toEqual({ w: 12 });
  expect(widgetOrder(result.widgets.reverse())).toEqual([
    { id: 'a', updatedAt: widgets[0]?.updatedAt, sortOrder: 0 },
    { id: 'b', updatedAt: widgets[1]?.updatedAt, sortOrder: 1 },
  ]);
});
