/** Only absolute calendar keys may become persisted forecasts. */
export function writablePeriod(key: string, now = new Date()) {
  const match = /^(20\d{2})(?:-(?:Q([1-4])|(0[1-9]|1[0-2])))?$/.exec(key);
  if (!match) return false;
  const endMonth = match[2] ? Number(match[2]) * 3 : Number(match[3] ?? 12);
  return now.getTime() < Date.UTC(Number(match[1]), endMonth, 1);
}
