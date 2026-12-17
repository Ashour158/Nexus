import { expect, it } from 'vitest';
import { computeDueDate } from '../lib/business-hours.js';

it('skips a local holiday after the Thursday close in Riyadh', () => {
  const calendar = { timeZone: 'Asia/Riyadh', businessDays: new Set([0,1,2,3,4]), startHour: 9, endHour: 17, holidays: ['2026-12-20'] };
  const now = new Date('2026-12-17T13:30:00Z');
  expect(computeDueDate(now, 60, true, calendar).toISOString()).toBe('2026-12-21T06:30:00.000Z');
  expect(computeDueDate(now, 60, false, calendar).toISOString()).toBe('2026-12-17T14:30:00.000Z');
});
