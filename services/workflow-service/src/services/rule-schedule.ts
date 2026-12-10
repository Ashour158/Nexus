import { CronParseError, describeCron, isValidTimeZone, nextCronRun, nextCronRuns, parseCron } from '../engine/cron.js';

/**
 * Recurring schedules for automation rules.
 *
 * A rule with `triggerType: 'schedule'` fires on a cron schedule in the tenant's
 * timezone instead of on a domain event. The schedule is stored as data:
 *
 *   triggerConfig: { schedule: { cron: "0 9 * * 1-5", timezone: "Africa/Cairo" } }
 *
 * Everything here is a pure function over that data, so the builder can preview
 * exactly the fire times the scheduler will use, and the scheduler has no way to
 * invent a schedule the builder could not show.
 */

export interface RuleSchedule {
  cron: string;
  timezone: string;
}

export type ScheduleParseResult =
  | { ok: true; schedule: RuleSchedule }
  | { ok: false; error: string };

/** The default timezone when a rule does not name one. */
export const DEFAULT_SCHEDULE_TIMEZONE = 'UTC';

/** Read and validate the schedule out of a rule's `triggerConfig`. */
export function readScheduleConfig(triggerConfig: unknown): ScheduleParseResult {
  if (!triggerConfig || typeof triggerConfig !== 'object') {
    return { ok: false, error: 'This rule has no schedule configured.' };
  }
  const schedule = (triggerConfig as { schedule?: unknown }).schedule;
  if (!schedule || typeof schedule !== 'object') {
    return { ok: false, error: 'This rule has no schedule configured.' };
  }
  const raw = schedule as { cron?: unknown; timezone?: unknown };

  if (typeof raw.cron !== 'string' || raw.cron.trim().length === 0) {
    return { ok: false, error: 'The schedule is missing a cron expression.' };
  }
  try {
    parseCron(raw.cron);
  } catch (err) {
    const message = err instanceof CronParseError ? err.message : 'The cron expression is not valid.';
    return { ok: false, error: message };
  }

  const timezone =
    typeof raw.timezone === 'string' && raw.timezone.trim().length > 0
      ? raw.timezone.trim()
      : DEFAULT_SCHEDULE_TIMEZONE;
  if (!isValidTimeZone(timezone)) {
    return {
      ok: false,
      error: `"${timezone}" is not a known timezone. Use an IANA name such as Africa/Cairo or Europe/London.`,
    };
  }

  return { ok: true, schedule: { cron: raw.cron.trim(), timezone } };
}

/** Next fire time strictly after `from`, or null when the schedule never fires. */
export function nextRunAtFor(schedule: RuleSchedule, from: Date): Date | null {
  try {
    return nextCronRun(parseCron(schedule.cron), from, schedule.timezone);
  } catch {
    return null;
  }
}

export interface SchedulePreview {
  valid: boolean;
  error?: string;
  cron?: string;
  timezone?: string;
  description?: string;
  nextRuns?: string[];
}

/**
 * What the builder shows under the schedule field: a sentence plus the next few
 * real fire times, computed the same way the scheduler computes them.
 */
export function previewSchedule(
  triggerConfig: unknown,
  from: Date = new Date(),
  count = 5
): SchedulePreview {
  const parsed = readScheduleConfig(triggerConfig);
  if (!parsed.ok) return { valid: false, error: parsed.error };
  const spec = parseCron(parsed.schedule.cron);
  return {
    valid: true,
    cron: parsed.schedule.cron,
    timezone: parsed.schedule.timezone,
    description: describeCron(parsed.schedule.cron, parsed.schedule.timezone),
    nextRuns: nextCronRuns(spec, from, parsed.schedule.timezone, count).map((d) => d.toISOString()),
  };
}

export interface ScheduleRuleValidation {
  errors: string[];
  schedule?: RuleSchedule;
  nextRunAt?: Date | null;
}

/**
 * Validation shared by the create/update routes and the builder's check button.
 *
 * A scheduled rule has no record to test conditions against, so conditions are
 * refused rather than silently evaluating to false forever (a rule that looks
 * configured and never fires is worse than one that will not save).
 */
export function validateScheduledRule(input: {
  triggerType?: string;
  triggerConfig?: unknown;
  conditions?: unknown;
  actions?: unknown;
  now?: Date;
}): ScheduleRuleValidation {
  const errors: string[] = [];
  if (input.triggerType !== 'schedule') return { errors };

  const parsed = readScheduleConfig(input.triggerConfig);
  if (!parsed.ok) {
    errors.push(parsed.error);
  }

  if (Array.isArray(input.conditions) && input.conditions.length > 0) {
    errors.push(
      'A scheduled rule has no record to check conditions against. Remove the conditions, or trigger the rule from a record event instead.'
    );
  }

  if (Array.isArray(input.actions) && input.actions.length === 0) {
    errors.push('A scheduled rule needs at least one action to run.');
  }

  if (errors.length > 0 || !parsed.ok) return { errors };

  const nextRunAt = nextRunAtFor(parsed.schedule, input.now ?? new Date());
  if (!nextRunAt) {
    errors.push('This schedule never fires (for example 30 February). Choose a date that exists.');
    return { errors };
  }
  return { errors, schedule: parsed.schedule, nextRunAt };
}
