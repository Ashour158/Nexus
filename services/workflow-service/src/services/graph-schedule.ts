import { ValidationError } from '@nexus/service-utils';
import { readScheduleConfig, nextRunAtFor } from './rule-schedule.js';

export const graphTimers = ['schedule', 'schedule.cron'];
type Schedule = { intervalMinutes?: number; dailyAt?: string; cron?: string; timezone?: string };

export function computeNextRunAt(schedule: Schedule, from = new Date()): Date | null {
  if ([schedule.intervalMinutes, schedule.dailyAt, schedule.cron].filter(x => x !== undefined).length !== 1) return null;
  const minutes = schedule.intervalMinutes;
  if (minutes !== undefined) {
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525600) return null;
    return new Date(from.getTime() + minutes * 60_000);
  }
  if (schedule.dailyAt !== undefined) {
    const match = typeof schedule.dailyAt === 'string' && /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(schedule.dailyAt.trim());
    if (!match) return null;
    schedule = { cron: Number(match[2]) + ' ' + Number(match[1]) + ' * * *', timezone: schedule.timezone };
  }
  const parsed = readScheduleConfig({ schedule });
  return parsed.ok ? nextRunAtFor(parsed.schedule, from) : null;
}

export function scheduleForGraph(trigger: string, conditions: unknown, at = new Date()) {
  if (!graphTimers.includes(trigger)) return null;
  const schedule = (conditions as {schedule?: Schedule} | null)?.schedule;
  const next = schedule && computeNextRunAt(schedule, at);
  if (!next) throw new ValidationError('Choose one valid interval, daily time or cron expression and a supported time zone.');
  return next;
}
