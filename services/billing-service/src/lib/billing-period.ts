/** Keep the original UTC billing day after short months, including leap years. */
export function advancePeriod(start: Date, period: string, anchorDay = start.getUTCDate()): Date {
  const interval = period.trim().toUpperCase();
  const end = new Date(start);
  if (interval === 'WEEKLY' || interval === 'DAILY') {
    end.setUTCDate(end.getUTCDate() + (interval === 'WEEKLY' ? 7 : 1));
    return end;
  }
  const months = interval === 'ANNUAL' || interval === 'YEARLY' ? 12 : interval === 'QUARTERLY' ? 3 : 1;
  end.setUTCMonth(end.getUTCMonth() + months + 1, 0);
  end.setUTCDate(Math.min(anchorDay, end.getUTCDate()));
  return end;
}
