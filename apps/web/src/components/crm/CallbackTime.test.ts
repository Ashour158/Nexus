import { expect, it } from 'vitest';
import { callbackInstant } from './CallbackTime';

it('keeps promises across offset changes, half-hour zones and ambiguous minutes', () => {
  const due = (day: string, zone: string, time = '15:00') => callbackInstant(day, { zone, time });
  expect(due('2026-12-21', 'Asia/Riyadh')).toBe('2026-12-21T12:00:00.000Z');
  expect(due('2026-12-21', 'Asia/Kolkata')).toBe('2026-12-21T09:30:00.000Z');
  expect(due('2026-03-08', 'America/New_York', '02:30')).toBeNull();
  expect(due('2026-11-01', 'America/New_York', '01:30')).toBeNull();
  expect(due('2026-11-01', 'Invalid')).toBeNull();
});
