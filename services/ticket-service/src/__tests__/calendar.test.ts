import { expect, it } from 'vitest';
import { computeDueDate, resumeDeadline } from '../lib/business-hours.js';

it('skips a local holiday after the Thursday close in Riyadh', () => {
  const calendar = { timeZone: 'Asia/Riyadh', businessDays: new Set([0,1,2,3,4]), startHour: 9, endHour: 17, holidays: ['2026-12-20'] };
  const now = new Date('2026-12-17T13:30:00Z');
  expect(computeDueDate(now, 60, true, calendar).toISOString()).toBe('2026-12-21T06:30:00.000Z');
  expect(computeDueDate(now, 60, false, calendar).toISOString()).toBe('2026-12-17T14:30:00.000Z');
});

it.each([
  ['America/New_York', '2026-12-18T21:30:00Z', '2026-12-22T14:30:00.000Z', '2026-12-23T14:30:00.000Z'],
  ['Asia/Dubai', '2026-12-18T12:30:00Z', '2026-12-22T05:30:00.000Z', '2026-12-23T05:30:00.000Z'],
])('counts Friday 16:30 to close then skips weekend and Monday holiday in %s', (timeZone, start, response, resolution) => {
  const calendar = { timeZone, businessDays: new Set([1,2,3,4,5]), startHour: 9, endHour: 17, holidays: ['2026-12-21'] };
  expect(computeDueDate(new Date(start), 60, true, calendar).toISOString()).toBe(response);
  expect(computeDueDate(new Date(start), 540, true, calendar).toISOString()).toBe(resolution);
});

it('resumes only the outstanding working time after a customer wait', () => {
  const calendar = { timeZone: 'America/New_York', businessDays: new Set([1,2,3,4,5]), startHour: 9, endHour: 17, holidays: ['2026-12-21'] };
  const paused = new Date('2026-12-18T21:45:00Z');
  const due = new Date('2026-12-22T14:30:00Z');
  const resumed = new Date('2026-12-22T15:00:00Z');
  expect(resumeDeadline(paused, due, resumed, true, calendar).toISOString()).toBe('2026-12-22T15:45:00.000Z');
  expect(resumeDeadline(paused, new Date(0), resumed, true, calendar).getTime()).toBe(0);
});
