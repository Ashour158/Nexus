import { expect, it, vi } from 'vitest';
import { mondayUtc, captureWeek } from './weekly-pipeline.js';
import type { CrmPrisma } from '../prisma.js';

it('uses Monday UTC even when a local timezone would put the date on Sunday', () => {
  expect(mondayUtc(new Date('2026-12-20T20:00:00-05:00')).toISOString()).toBe('2026-12-21T00:00:00.000Z');
  expect(mondayUtc(new Date('2026-12-20T23:59:59Z')).toISOString()).toBe('2026-12-14T00:00:00.000Z');
});
it('stores the actual observation, never reconstructs missing weeks or overwrites a duplicate', async () => {
  const findMany = vi.fn().mockResolvedValue([{id:'one', stage:{name:'Proposal'}, amount:'25.00'}]);
  const createMany = vi.fn().mockResolvedValueOnce({count:1}).mockResolvedValueOnce({count:0});
  const db = {deal:{findMany},dealWeeklySnapshot:{createMany}} as unknown as CrmPrisma;
  expect(await captureWeek(db,'tenant')).toBe(1);
  expect(await captureWeek(db,'tenant')).toBe(0);
  expect(findMany.mock.calls[0]![0].where).toMatchObject({tenantId:'tenant',deletedAt:null,isWorkspaceSample:false});
  expect(createMany.mock.calls[0]![0]).toMatchObject({skipDuplicates:true,data:[
    {tenantId:'tenant',dealId:'one',stageName:'Proposal',amount:'25.00',observedAt:expect.any(Date)},
  ]});
});
