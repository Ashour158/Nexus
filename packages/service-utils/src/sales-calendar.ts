type Region = {
  timeZone: string;
  workingDays: number[];
  holidays?: string[];
  openHour: number;
  closeHour: number;
};

// Calendar dates are expressed as UTC milliseconds solely for date arithmetic.
// The conversion to/from real instants always uses the workspace's IANA zone.
export function salesCalendar(tenantId: string) {
  const source = process.env.CRM_SALES_CALENDARS;
  const config: Record<string, Region> = source ? JSON.parse(source) : {};
  const enabled = Object.hasOwn(config, tenantId);
  const region = enabled ? config[tenantId] : {
    timeZone: 'UTC', workingDays: [1, 2, 3, 4, 5], openHour: 0, closeHour: 24,
  };
  const { timeZone, workingDays, holidays = [], openHour, closeHour } = region;
  if (typeof timeZone !== 'string' || !timeZone || !Array.isArray(workingDays) || !workingDays.length ||
      !workingDays.every(day => Number.isInteger(day) && day >= 0 && day <= 6) ||
      !Number.isInteger(openHour) || !Number.isInteger(closeHour) ||
      openHour < 0 || closeHour > 24 || openHour >= closeHour ||
      !Array.isArray(holidays) || !holidays.every(date =>
        typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(date).toISOString().slice(0, 10) === date)) {
    throw new Error('Invalid regional sales calendar');
  }
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const dayMs = 86_400_000;
  const localMinute = (epoch: number) => {
    const fields = Object.fromEntries(clock.formatToParts(epoch).map(part => [part.type, Number(part.value)]));
    return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
  };
  const localDate = (epoch: number) => Math.floor(localMinute(epoch) / dayMs) * dayMs;
  const closed = new Set(holidays);
  const works = (date: number) => workingDays.includes(new Date(date).getUTCDay()) &&
    !closed.has(new Date(date).toISOString().slice(0, 10));
  function instant(local: number) {
    // Resolve each boundary independently so DST changes between shifts are respected.
    let guess = local;
    for (let i = 0; i < 3; i++) {
      const delta = local - localMinute(guess);
      if (!delta) return guess;
      guess += delta;
    }
    // Missing wall time during a spring transition. Advance to the first valid minute.
    let cursor = guess - 4 * 3600000;
    while (cursor < guess + 4 * 3600000 && localMinute(cursor) < local) cursor += 60000;
    return cursor;
  }
  function deadline(start: Date, minutes: number) {
    let remaining = minutes * 60000;
    if (!enabled) return new Date(start.getTime() + remaining);
    let date = localDate(start.getTime());
    // Bound the search even on a one-hour, one-day week.
    const limit = date + (Math.ceil(minutes / 60) + closed.size + 100) * 7 * dayMs;
    for (; date <= limit; date += dayMs) {
      if (!works(date)) continue;
      const from = Math.max(start.getTime(), instant(date + openHour * 3600000));
      const available = instant(date + closeHour * 3600000) - from;
      if (available <= 0) continue;
      if (remaining <= available) return new Date(from + remaining);
      remaining -= available;
    }
    throw new Error('No available working time for sales deadline');
  }
  return { timeZone, workingDays, works, localDate, deadline, enabled };
}
