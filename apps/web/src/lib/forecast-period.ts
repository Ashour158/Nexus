/** Use the same UTC accounting boundaries as CRM and Planning. */
export function forecastPeriod(period: string, date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  if (period === 'this_month') return year + '-' + String(month + 1).padStart(2, '0');
  if (period === 'this_year') return String(year);
  if (period !== 'this_quarter' && period !== 'next_quarter') throw new Error('Invalid forecast period');
  const index = Math.floor(month / 3) + (period === 'next_quarter' ? 1 : 0);
  return (year + Math.floor(index / 4)) + '-Q' + ((index % 4) + 1);
}
