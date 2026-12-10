/**
 * Safe, dependency-free cron scheduling for workflow rules.
 *
 * Why hand-rolled instead of a library or `eval`: a schedule is authored by a
 * non-developer in the builder UI, so the expression must be parsed as DATA.
 * Nothing here constructs a function, evaluates a string, or reads the system
 * clock implicitly — every entry point takes an explicit instant and an explicit
 * IANA timezone, which is what makes the behaviour testable.
 *
 * Supported grammar — the classic 5 fields, in this order:
 *
 *   ┌───────────── minute      0-59
 *   │ ┌─────────── hour        0-23
 *   │ │ ┌───────── day of month 1-31
 *   │ │ │ ┌─────── month       1-12 or JAN-DEC
 *   │ │ │ │ ┌───── day of week  0-7 (0 and 7 are Sunday) or SUN-SAT
 *   │ │ │ │ │
 *   * * * * *
 *
 * Each field accepts `*`, a single value, a range `a-b`, a step `* /n` or `a-b/n`,
 * and comma-separated lists of those. Names are case-insensitive.
 *
 * Deliberately rejected (with an actionable message rather than a silent
 * misinterpretation): a 6-field (seconds) expression, `@reboot`/`@yearly`
 * shorthands, and the Quartz-only `L` / `W` / `#` modifiers.
 *
 * Day-of-month + day-of-week semantics follow Vixie cron: when BOTH are
 * restricted (neither is `*`), a day matches if EITHER matches.
 */

export class CronParseError extends Error {
  constructor(
    message: string,
    public readonly field?: string
  ) {
    super(message);
    this.name = 'CronParseError';
  }
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

export interface CronSpec {
  /** The normalized source expression. */
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** True when the day-of-month field was `*` (Vixie OR-rule bookkeeping). */
  domWildcard: boolean;
  /** True when the day-of-week field was `*`. */
  dowWildcard: boolean;
}

interface FieldBounds {
  name: string;
  min: number;
  max: number;
  names?: Record<string, number>;
  /** Optional post-parse normalization (dow 7 -> 0). */
  normalize?: (value: number) => number;
}

const FIELDS: FieldBounds[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES },
  { name: 'day-of-week', min: 0, max: 7, names: DOW_NAMES, normalize: (v) => (v === 7 ? 0 : v) },
];

/** Parse one field of a cron expression into the set of values it matches. */
function parseField(raw: string, bounds: FieldBounds): Set<number> {
  const text = raw.trim();
  if (text.length === 0) {
    throw new CronParseError(`The ${bounds.name} field is empty.`, bounds.name);
  }
  const out = new Set<number>();

  for (const chunk of text.split(',')) {
    const part = chunk.trim();
    if (part.length === 0) {
      throw new CronParseError(`The ${bounds.name} field has an empty list item.`, bounds.name);
    }
    if (/[LW#]/i.test(part) && !bounds.names?.[part.toUpperCase()]) {
      throw new CronParseError(
        `"${part}" uses a special modifier (L, W or #) that is not supported. Use a plain value, range or step.`,
        bounds.name
      );
    }

    const [rangePart, stepPart, ...rest] = part.split('/');
    if (rest.length > 0) {
      throw new CronParseError(`"${part}" has more than one "/" in the ${bounds.name} field.`, bounds.name);
    }

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new CronParseError(
          `"${part}": the step after "/" must be a whole number in the ${bounds.name} field.`,
          bounds.name
        );
      }
      step = Number(stepPart);
      if (step < 1) {
        throw new CronParseError(`"${part}": the step must be at least 1 in the ${bounds.name} field.`, bounds.name);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = bounds.min;
      end = bounds.max;
    } else if (rangePart.includes('-')) {
      const [a, b, ...extra] = rangePart.split('-');
      if (extra.length > 0) {
        throw new CronParseError(`"${part}" has too many "-" separators in the ${bounds.name} field.`, bounds.name);
      }
      start = parseValue(a, bounds);
      end = parseValue(b, bounds);
      if (start > end) {
        throw new CronParseError(
          `"${part}": the range start ${start} is after its end ${end} in the ${bounds.name} field.`,
          bounds.name
        );
      }
    } else {
      start = parseValue(rangePart, bounds);
      // A bare value with a step ("5/10") means "from 5 to the maximum, every 10".
      end = stepPart !== undefined ? bounds.max : start;
    }

    for (let v = start; v <= end; v += step) {
      out.add(bounds.normalize ? bounds.normalize(v) : v);
    }
  }

  if (out.size === 0) {
    throw new CronParseError(`The ${bounds.name} field matches no value.`, bounds.name);
  }
  return out;
}

function parseValue(token: string, bounds: FieldBounds): number {
  const raw = token.trim();
  if (raw.length === 0) {
    throw new CronParseError(`The ${bounds.name} field has a missing value.`, bounds.name);
  }
  const named = bounds.names?.[raw.toUpperCase()];
  const value = named ?? (/^\d+$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isFinite(value)) {
    throw new CronParseError(
      `"${raw}" is not a valid value for the ${bounds.name} field (allowed ${bounds.min}-${bounds.max}).`,
      bounds.name
    );
  }
  if (value < bounds.min || value > bounds.max) {
    throw new CronParseError(
      `"${raw}" is out of range for the ${bounds.name} field (allowed ${bounds.min}-${bounds.max}).`,
      bounds.name
    );
  }
  return value;
}

/** Parse a 5-field cron expression. Throws {@link CronParseError} when invalid. */
export function parseCron(expression: string): CronSpec {
  if (typeof expression !== 'string' || expression.trim().length === 0) {
    throw new CronParseError('The schedule is empty.');
  }
  const normalized = expression.trim().replace(/\s+/g, ' ');

  if (normalized.startsWith('@')) {
    throw new CronParseError(
      `"${normalized}" is a shorthand macro; write the five fields explicitly (minute hour day-of-month month day-of-week).`
    );
  }
  const parts = normalized.split(' ');
  if (parts.length === 6) {
    throw new CronParseError(
      'Six fields are not supported: the first field would be seconds. Use the five-field form (minute hour day-of-month month day-of-week).'
    );
  }
  if (parts.length !== 5) {
    throw new CronParseError(
      `Expected five fields (minute hour day-of-month month day-of-week) but found ${parts.length}.`
    );
  }

  return {
    expression: normalized,
    minutes: parseField(parts[0], FIELDS[0]),
    hours: parseField(parts[1], FIELDS[1]),
    daysOfMonth: parseField(parts[2], FIELDS[2]),
    months: parseField(parts[3], FIELDS[3]),
    daysOfWeek: parseField(parts[4], FIELDS[4]),
    domWildcard: parts[2].trim() === '*',
    dowWildcard: parts[4].trim() === '*',
  };
}

/** True when `expression` is a valid 5-field cron expression. */
export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

// ─── Timezone-aware calendar math ────────────────────────────────────────────

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  });
  formatterCache.set(timeZone, fmt);
  return fmt;
}

/** Validate an IANA timezone name. Returns false for unknown zones. */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim().length === 0) return false;
  try {
    formatterFor(timeZone.trim());
    // Some engines accept a bogus zone at construction; force a format call.
    formatterFor(timeZone.trim()).format(new Date());
    return true;
  } catch {
    return false;
  }
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

/** Read the wall-clock parts of `instant` in `timeZone`. */
export function getLocalParts(instant: Date, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const weekdayLabel = pick('weekday');
  return {
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    // h23 can render midnight as "24" in some ICU builds; fold it to 0.
    hour: Number(pick('hour')) % 24,
    minute: Number(pick('minute')),
    second: Number(pick('second')),
    weekday: WEEKDAY_INDEX[weekdayLabel] ?? 0,
  };
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds (local - UTC). */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const p = getLocalParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  // Drop sub-second precision so the offset is a clean number of seconds.
  return asUtc - (instant.getTime() - instant.getMilliseconds());
}

/**
 * Convert a wall-clock time in `timeZone` to a UTC instant.
 *
 * DST edges are handled the way a scheduler should:
 *  - a wall time that does not exist (spring forward) resolves to the instant the
 *    clock jumped past it, so a 02:30 daily job still fires that day;
 *  - a wall time that happens twice (fall back) resolves to the FIRST occurrence,
 *    so a job does not double-fire.
 */
export function zonedTimeToUtc(
  parts: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string
): Date {
  const naive = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
  // Two correction passes: the first lands within one DST transition of the
  // answer, the second pins the exact offset for that instant.
  const firstGuess = naive - zoneOffsetMs(new Date(naive), timeZone);
  const secondGuess = naive - zoneOffsetMs(new Date(firstGuess), timeZone);

  const matches = (candidate: number): boolean => {
    const p = getLocalParts(new Date(candidate), timeZone);
    return (
      p.year === parts.year &&
      p.month === parts.month &&
      p.day === parts.day &&
      p.hour === parts.hour &&
      p.minute === parts.minute
    );
  };

  // An unambiguous wall time matches on the first candidate (or the second, for
  // a fall-back repeat where the first candidate is the earlier occurrence).
  if (matches(firstGuess)) return new Date(firstGuess);
  if (matches(secondGuess)) return new Date(secondGuess);

  // Neither candidate reproduces the wall time, so it falls inside a
  // spring-forward gap. Return the later instant: the clock jumped past the
  // requested time, and firing just after the jump is what a scheduler owes.
  return new Date(Math.max(firstGuess, secondGuess));
}

function dayMatches(spec: CronSpec, month: number, day: number, weekday: number): boolean {
  if (!spec.months.has(month)) return false;
  const domHit = spec.daysOfMonth.has(day);
  const dowHit = spec.daysOfWeek.has(weekday);
  // Vixie cron: if both day fields are restricted, either may match.
  if (spec.domWildcard && spec.dowWildcard) return true;
  if (spec.domWildcard) return dowHit;
  if (spec.dowWildcard) return domHit;
  return domHit || dowHit;
}

const MAX_LOOKAHEAD_DAYS = 366 * 8;

/**
 * The next instant strictly after `after` that matches `spec`, evaluated in
 * `timeZone`. Returns null when nothing matches within eight years (e.g. `0 0 30 2 *`).
 */
export function nextCronRun(
  spec: CronSpec,
  after: Date,
  timeZone = 'UTC'
): Date | null {
  const start = new Date(after.getTime() + 1000); // strictly after, second precision
  const local = getLocalParts(start, timeZone);

  const hours = [...spec.hours].sort((a, b) => a - b);
  const minutes = [...spec.minutes].sort((a, b) => a - b);

  // Walk calendar days in the zone; for each matching day try its matching
  // wall-clock times in ascending order.
  let cursor = new Date(Date.UTC(local.year, local.month - 1, local.day));
  for (let i = 0; i < MAX_LOOKAHEAD_DAYS; i++) {
    const y = cursor.getUTCFullYear();
    const m = cursor.getUTCMonth() + 1;
    const d = cursor.getUTCDate();
    const weekday = cursor.getUTCDay();

    if (dayMatches(spec, m, d, weekday)) {
      for (const hour of hours) {
        for (const minute of minutes) {
          const candidate = zonedTimeToUtc({ year: y, month: m, day: d, hour, minute }, timeZone);
          if (candidate.getTime() > after.getTime()) return candidate;
        }
      }
    }
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }
  return null;
}

/** The next `count` fire times after `after`. */
export function nextCronRuns(
  spec: CronSpec,
  after: Date,
  timeZone = 'UTC',
  count = 5
): Date[] {
  const out: Date[] = [];
  let cursor = after;
  for (let i = 0; i < count; i++) {
    const next = nextCronRun(spec, cursor, timeZone);
    if (!next) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

// ─── Human-readable description (the builder explains the schedule) ──────────

const DOW_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_LABELS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function listLabel(values: number[], labels?: string[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const named = labels ? sorted.map((v) => labels[v] ?? String(v)) : sorted.map(String);
  if (named.length === 1) return named[0];
  if (named.length === 2) return `${named[0]} and ${named[1]}`;
  return `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
}

/**
 * Turn a parsed schedule into one plain-English sentence a non-developer can
 * check at a glance. Falls back to quoting the expression rather than inventing
 * a description it cannot justify.
 */
export function describeCron(expression: string, timeZone = 'UTC'): string {
  let spec: CronSpec;
  try {
    spec = parseCron(expression);
  } catch (err) {
    return `Invalid schedule (${err instanceof Error ? err.message : String(err)})`;
  }

  const minutes = [...spec.minutes].sort((a, b) => a - b);
  const hours = [...spec.hours].sort((a, b) => a - b);
  const domCount = spec.daysOfMonth.size;
  const monthCount = spec.months.size;
  const dowCount = spec.daysOfWeek.size;

  // Pure interval pattern: `*/n * * * *`.
  if (spec.expression.match(/^\*\/(\d+) \* \* \* \*$/)) {
    const step = Number(spec.expression.split(' ')[0].slice(2));
    const zone = timeZone === 'UTC' ? '' : ` (${timeZone})`;
    return step === 1
      ? `Every minute${zone}`
      : `Every ${step} minutes${zone}`;
  }

  const weekdayOnly =
    dowCount === 5 && [1, 2, 3, 4, 5].every((d) => spec.daysOfWeek.has(d)) && domCount === 31;
  const everyDay = domCount === 31 && dowCount === 7;
  const zoneSuffix = timeZone === 'UTC' ? '' : ` (${timeZone})`;

  if (hours.length === 1 && minutes.length === 1 && weekdayOnly && monthCount === 12) {
    return `Every weekday at ${pad2(hours[0])}:${pad2(minutes[0])}${zoneSuffix}`;
  }

  const parts: string[] = [];
  if (monthCount < 12) {
    parts.push(`in ${listLabel([...spec.months], [''].concat(MONTH_LABELS))}`);
  }

  if (dowCount < 7 && domCount === 31) {
    parts.push(`on ${listLabel([...spec.daysOfWeek], DOW_LABELS)}`);
  } else if (domCount < 31 && dowCount === 7) {
    parts.push(`on day ${listLabel([...spec.daysOfMonth])} of the month`);
  } else if (domCount < 31 && dowCount < 7) {
    parts.push(
      `on day ${listLabel([...spec.daysOfMonth])} of the month or on ${listLabel([...spec.daysOfWeek], DOW_LABELS)}`
    );
  }

  if (hours.length === 1 && minutes.length === 1) {
    const time = `${pad2(hours[0])}:${pad2(minutes[0])}`;
    const dayText = everyDay && parts.length === 0 ? 'every day' : parts.join(' ');
    return `Runs ${dayText} at ${time}${zoneSuffix}`.replace(/\s+/g, ' ');
  }

  if (hours.length === 1) {
    const minuteText = minutes.length === 1 ? pad2(minutes[0]) : listLabel(minutes);
    const dayText = parts.length > 0 ? parts.join(' ') : 'every day';
    return `Runs ${dayText} during hour ${pad2(hours[0])}, at minute ${minuteText}${zoneSuffix}`;
  }

  const dayText = parts.length > 0 ? parts.join(' ') : 'every day';
  return `Runs ${dayText} at hours ${listLabel(hours)}${zoneSuffix}`;
}
