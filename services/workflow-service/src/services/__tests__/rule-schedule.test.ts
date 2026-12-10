import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCHEDULE_TIMEZONE,
  nextRunAtFor,
  previewSchedule,
  readScheduleConfig,
  validateScheduledRule,
} from '../rule-schedule.js';

const cfg = (cron: string, timezone?: string) => ({ schedule: { cron, ...(timezone ? { timezone } : {}) } });

describe('readScheduleConfig', () => {
  it('reads a valid schedule', () => {
    const result = readScheduleConfig(cfg('0 9 * * 1-5', 'Africa/Cairo'));
    expect(result).toEqual({ ok: true, schedule: { cron: '0 9 * * 1-5', timezone: 'Africa/Cairo' } });
  });

  it('defaults the timezone to UTC when none is given', () => {
    const result = readScheduleConfig(cfg('0 9 * * *'));
    expect(result.ok && result.schedule.timezone).toBe(DEFAULT_SCHEDULE_TIMEZONE);
  });

  it('reports a missing schedule', () => {
    expect(readScheduleConfig({})).toMatchObject({ ok: false, error: expect.stringMatching(/no schedule/i) });
    expect(readScheduleConfig(null)).toMatchObject({ ok: false });
  });

  it('reports an invalid cron expression in plain language', () => {
    const result = readScheduleConfig(cfg('0 25 * * *'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/out of range for the hour field/);
  });

  it('reports an unknown timezone', () => {
    const result = readScheduleConfig(cfg('0 9 * * *', 'Mars/Olympus'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not a known timezone/);
  });
});

describe('nextRunAtFor', () => {
  it('computes the next fire in the schedule timezone', () => {
    const next = nextRunAtFor({ cron: '0 9 * * *', timezone: 'Africa/Cairo' }, new Date('2026-12-10T06:30:00Z'));
    expect(next?.toISOString()).toBe('2026-12-10T07:00:00.000Z');
  });
});

describe('previewSchedule', () => {
  it('describes the schedule and lists the next real fire times', () => {
    const preview = previewSchedule(cfg('0 9 * * 1-5', 'Africa/Cairo'), new Date('2026-12-10T06:30:00Z'), 3);
    expect(preview.valid).toBe(true);
    expect(preview.description).toBe('Every weekday at 09:00 (Africa/Cairo)');
    expect(preview.nextRuns).toEqual([
      '2026-12-10T07:00:00.000Z', // Thursday 09:00 Cairo
      '2026-12-11T07:00:00.000Z', // Friday
      '2026-12-14T07:00:00.000Z', // Monday (weekend skipped)
    ]);
  });

  it('passes the parse error through instead of inventing a preview', () => {
    const preview = previewSchedule(cfg('nope'));
    expect(preview.valid).toBe(false);
    expect(preview.error).toBeTruthy();
    expect(preview.nextRuns).toBeUndefined();
  });
});

describe('validateScheduledRule', () => {
  it('ignores non-schedule rules', () => {
    expect(validateScheduledRule({ triggerType: 'record_action' }).errors).toEqual([]);
  });

  it('accepts a valid schedule and returns its first fire time', () => {
    const result = validateScheduledRule({
      triggerType: 'schedule',
      triggerConfig: cfg('0 9 * * *', 'UTC'),
      conditions: [],
      actions: [{ type: 'SEND_NOTIFICATION' }],
      now: new Date('2026-12-10T06:30:00Z'),
    });
    expect(result.errors).toEqual([]);
    expect(result.nextRunAt?.toISOString()).toBe('2026-12-10T09:00:00.000Z');
  });

  it('refuses conditions on a scheduled rule, because there is no record to test', () => {
    const result = validateScheduledRule({
      triggerType: 'schedule',
      triggerConfig: cfg('0 9 * * *'),
      conditions: [{ field: 'amount', operator: 'gt', value: 10 }],
      actions: [{ type: 'SEND_NOTIFICATION' }],
    });
    expect(result.errors.join(' ')).toMatch(/no record to check conditions against/);
  });

  it('requires at least one action', () => {
    const result = validateScheduledRule({
      triggerType: 'schedule',
      triggerConfig: cfg('0 9 * * *'),
      conditions: [],
      actions: [],
    });
    expect(result.errors.join(' ')).toMatch(/at least one action/);
  });

  it('refuses a schedule that never fires', () => {
    const result = validateScheduledRule({
      triggerType: 'schedule',
      triggerConfig: cfg('0 0 30 2 *'),
      conditions: [],
      actions: [{ type: 'SEND_NOTIFICATION' }],
      now: new Date('2026-12-10T00:00:00Z'),
    });
    expect(result.errors.join(' ')).toMatch(/never fires/);
  });
});
