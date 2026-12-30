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

export type QuotaCadence='month'|'quarter'|'year';
export function quotaWindow(month:string,cadence:QuotaCadence,now=new Date()){
  const match=/^(20\d{2})-(0[1-9]|1[0-2])$/.exec(month);
  if(!match)return null;
  const year=Number(match[1]);
  const n=Number(match[2]);
  const quarter=Math.ceil(n/3);
  const end=cadence==='month'?n:cadence==='quarter'?quarter*3:12;
  return {
    period:cadence==='month'?month:cadence==='quarter'?year+'-Q'+quarter:String(year),
    closed:now.getTime()>=Date.UTC(year,end,1),
  };
}
