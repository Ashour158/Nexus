import { it, expect } from 'vitest';
import { scheduleForGraph } from './graph-schedule.js';
import { planBranches } from '../engine/branch-plan.js';
import { previewGraph } from '../engine/simulate.js';

const now = new Date('2026-12-30T06:10:00Z');
it.each(['schedule.cron', 'schedule'])('computes the next %s slot for interval, local daily and cron', trigger => {
  const slot = (schedule: object) => scheduleForGraph(trigger, {schedule}, now)?.toISOString();
  expect(slot({intervalMinutes:15})).toBe('2026-12-30T06:25:00.000Z');
  expect(slot({dailyAt:'09:30', timezone:'Africa/Cairo'})).toBe('2026-12-30T07:30:00.000Z');
  expect(slot({cron:'30 9 * * 1-5', timezone:'Africa/Cairo'})).toBe('2026-12-30T07:30:00.000Z');
  for(const bad of [{},{intervalMinutes:0},{dailyAt:'26:12'},{cron:'invalid'},{dailyAt:'09:30',timezone:'not-a-zone'}]) {
    expect(()=>slot(bad)).toThrow();
  }
});

it('previews each branch and rejects overlapping uncontrolled paths before running', async () => {
  const nodes = [{id:'t',type:'TRIGGER' as const},{id:'a',type:'END' as const},{id:'b',type:'END' as const}];
  const edges = [{from:'t',to:'a'},{from:'t',to:'b'}];
  const result = await previewGraph('tenant',{kind:'service'},{nodes,edges},{});
  expect(result.steps.map(step=>step.nodeId)).toEqual(['t','a','b']);
  expect(()=>planBranches(nodes,[...edges,{from:'a',to:'b'}])).toThrow(/Ambiguous/);
});
