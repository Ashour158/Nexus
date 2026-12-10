import { describe, expect, it } from 'vitest';
import {
  CronParseError,
  describeCron,
  getLocalParts,
  isValidCron,
  isValidTimeZone,
  nextCronRun,
  nextCronRuns,
  parseCron,
  zonedTimeToUtc,
} from '../cron.js';

const utc = (iso: string) => new Date(iso);

describe('parseCron', () => {
  it('parses the wildcard expression', () => {
    const spec = parseCron('* * * * *');
    expect(spec.minutes.size).toBe(60);
    expect(spec.hours.size).toBe(24);
    expect(spec.daysOfMonth.size).toBe(31);
    expect(spec.months.size).toBe(12);
    expect(spec.daysOfWeek.size).toBe(7);
    expect(spec.domWildcard).toBe(true);
    expect(spec.dowWildcard).toBe(true);
  });

  it('normalizes Sunday written as 7 to 0', () => {
    const spec = parseCron('0 9 * * 7');
    expect([...spec.daysOfWeek]).toEqual([0]);
  });

  it('accepts month and weekday names case-insensitively', () => {
    const spec = parseCron('30 8 * jan,Mar mon-fri');
    expect([...spec.months].sort((a, b) => a - b)).toEqual([1, 3]);
    expect([...spec.daysOfWeek].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('expands steps and ranges', () => {
    const spec = parseCron('*/15 9-17 1-10/5 * *');
    expect([...spec.minutes].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
    expect([...spec.hours].sort((a, b) => a - b)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...spec.daysOfMonth].sort((a, b) => a - b)).toEqual([1, 6]);
  });

  it('collapses repeated whitespace', () => {
    expect(parseCron('  0   9  *  *  * ').expression).toBe('0 9 * * *');
  });

  it('rejects a six-field expression and names the seconds field', () => {
    expect(() => parseCron('0 0 9 * * *')).toThrow(CronParseError);
    expect(() => parseCron('0 0 9 * * *')).toThrow(/seconds/i);
  });

  it('rejects macros, Quartz modifiers and out-of-range values', () => {
    expect(() => parseCron('@daily')).toThrow(/shorthand/i);
    expect(() => parseCron('0 9 L * *')).toThrow(/not supported/i);
    expect(() => parseCron('60 * * * *')).toThrow(/out of range/i);
    expect(() => parseCron('0 24 * * *')).toThrow(/out of range/i);
    expect(() => parseCron('0 9 * * 9')).toThrow(/out of range/i);
    expect(() => parseCron('0 9 * *')).toThrow(/five fields/i);
  });

  it('rejects a reversed range and a zero step', () => {
    expect(() => parseCron('0 17-9 * * *')).toThrow(/after its end/i);
    expect(() => parseCron('*/0 * * * *')).toThrow(/at least 1/i);
  });

  it('reports validity without throwing', () => {
    expect(isValidCron('0 9 * * 1-5')).toBe(true);
    expect(isValidCron('nope')).toBe(false);
    expect(isValidCron('')).toBe(false);
  });
});

describe('timezone conversion', () => {
  it('reads wall-clock parts in a zone', () => {
    const parts = getLocalParts(utc('2026-12-10T06:30:00Z'), 'Africa/Cairo');
    expect(parts).toMatchObject({ year: 2026, month: 12, day: 10, hour: 8, minute: 30 });
    expect(parts.weekday).toBe(4); // Thursday
  });

  it('converts a wall-clock time to the correct UTC instant', () => {
    // Cairo is UTC+2 in winter.
    const instant = zonedTimeToUtc({ year: 2026, month: 12, day: 10, hour: 9, minute: 0 }, 'Africa/Cairo');
    expect(instant.toISOString()).toBe('2026-12-10T07:00:00.000Z');
  });

  it('validates IANA zone names', () => {
    expect(isValidTimeZone('Europe/London')).toBe(true);
    expect(isValidTimeZone('Africa/Cairo')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });
});

describe('nextCronRun', () => {
  it('finds the next weekday 09:00 in UTC', () => {
    const spec = parseCron('0 9 * * 1-5');
    // Friday 2026-12-11 08:59 UTC -> same day 09:00
    expect(nextCronRun(spec, utc('2026-12-11T08:59:00Z'), 'UTC')?.toISOString()).toBe(
      '2026-12-11T09:00:00.000Z'
    );
    // Friday 09:00 exactly -> Monday 09:00 (weekend skipped)
    expect(nextCronRun(spec, utc('2026-12-11T09:00:00Z'), 'UTC')?.toISOString()).toBe(
      '2026-12-14T09:00:00.000Z'
    );
  });

  it('is strictly after the reference instant', () => {
    const spec = parseCron('*/15 * * * *');
    const next = nextCronRun(spec, utc('2026-12-10T10:00:00Z'), 'UTC');
    expect(next?.toISOString()).toBe('2026-12-10T10:15:00.000Z');
  });

  it('honours the tenant timezone, not the server clock', () => {
    const spec = parseCron('0 9 * * *');
    const next = nextCronRun(spec, utc('2026-12-10T06:30:00Z'), 'Africa/Cairo');
    // 09:00 Cairo == 07:00Z
    expect(next?.toISOString()).toBe('2026-12-10T07:00:00.000Z');
  });

  it('crosses a spring-forward gap without skipping the day', () => {
    // America/New_York springs forward 2026-03-08 02:00 -> 03:00, so 02:30 does
    // not exist that day. The job must still run that day.
    const spec = parseCron('30 2 * * *');
    const next = nextCronRun(spec, utc('2026-03-07T12:00:00Z'), 'America/New_York');
    expect(next).not.toBeNull();
    const local = getLocalParts(next as Date, 'America/New_York');
    expect(local.day).toBe(8);
    expect(local.hour).toBeGreaterThanOrEqual(3);
  });

  it('does not fire twice on a fall-back day', () => {
    // America/New_York falls back 2026-11-01 02:00 -> 01:00, so 01:30 happens twice.
    const spec = parseCron('30 1 * * *');
    const first = nextCronRun(spec, utc('2026-11-01T00:00:00Z'), 'America/New_York');
    expect(first).not.toBeNull();
    const second = nextCronRun(spec, first as Date, 'America/New_York');
    expect(second).not.toBeNull();
    // The next fire is the following day, not the repeated 01:30.
    expect(getLocalParts(second as Date, 'America/New_York').day).toBe(2);
  });

  it('returns null for an impossible date', () => {
    const spec = parseCron('0 0 30 2 *');
    expect(nextCronRun(spec, utc('2026-12-10T00:00:00Z'), 'UTC')).toBeNull();
  });

  it('lists the next five occurrences in order', () => {
    const spec = parseCron('0 8 * * 1');
    const runs = nextCronRuns(spec, utc('2026-12-10T00:00:00Z'), 'UTC', 5);
    expect(runs).toHaveLength(5);
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2026-12-14T08:00:00.000Z',
      '2026-12-21T08:00:00.000Z',
      '2026-12-28T08:00:00.000Z',
      '2027-01-04T08:00:00.000Z',
      '2027-01-11T08:00:00.000Z',
    ]);
  });
});

describe('describeCron', () => {
  it('describes intervals', () => {
    expect(describeCron('*/15 * * * *')).toBe('Every 15 minutes');
    expect(describeCron('*/15 * * * *', 'Africa/Cairo')).toBe('Every 15 minutes (Africa/Cairo)');
  });

  it('describes a weekday morning job', () => {
    expect(describeCron('0 9 * * 1-5')).toBe('Every weekday at 09:00');
  });

  it('describes a daily job with a timezone', () => {
    expect(describeCron('30 8 * * *', 'Africa/Cairo')).toBe('Runs every day at 08:30 (Africa/Cairo)');
  });

  it('describes a specific weekday', () => {
    expect(describeCron('0 7 * * 1')).toBe('Runs on Monday at 07:00');
  });

  it('quotes the error for an invalid expression instead of guessing', () => {
    expect(describeCron('bad')).toMatch(/^Invalid schedule/);
  });
});
