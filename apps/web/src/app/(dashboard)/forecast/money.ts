import type { InspectedDeal } from './movement';

export function mills(value: InspectedDeal['amount']) {
  if (value == null || !/^-?\d{1,16}(?:\.\d{1,3})?$/.test(String(value))) return null;
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(3, '0'));
}
