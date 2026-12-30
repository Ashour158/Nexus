/** Keep the dashboard and its workbook on the same ordered sample.
 * Blank observations stay blank. Only observed values contribute to a sum.
 * Growth compares adjacent periods and competition ranks share ties.
 */
export function calculateSeries(
  values: readonly unknown[],
  operation: 'percent_of_total' | 'running_total' | 'growth' | 'rank',
): Array<number | null> {
  const series = values.map(value => {
    const n = typeof value === 'number' ? value
      : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(n) ? n : null;
  });
  const observed = series.filter((v): v is number => v !== null);
  const total = observed.reduce((a, b) => a + b, 0);
  const ranks = new Map<number, number>();
  if (operation === 'rank') {
    observed.sort((a, b) => b - a).forEach((v, i) => {
      if (!ranks.has(v)) ranks.set(v, i + 1);
    });
  }
  let running = 0;
  const finite = (n: number) => Number.isFinite(n) ? n : null;
  return series.map((value, index) => {
    if (value === null) return null;
    if (operation === 'rank') return ranks.get(value) ?? null;
    if (operation === 'running_total') {
      running += value;
      return finite(running);
    }
    if (operation === 'percent_of_total') {
      return total && Number.isFinite(total) ? finite(value / total * 100) : null;
    }
    const previous = series[index - 1];
    return previous ? finite((value - previous) / Math.abs(previous) * 100) : null;
  });
}
