/**
 * Tax rate units, in one place.
 *
 * `TaxRate.rate` is stored as a FRACTION: 0.15 means 15%. The pricing engine and the
 * invoice issuer read it that way and multiply by 100. People type percentages, so
 * the form works in percent and every crossing of the boundary goes through the two
 * functions here: write with `percentToStoredRate`, read with `storedRateToPercent`.
 * Display and write sharing one conversion is what keeps them from drifting apart.
 */

/** What the settings form starts with, in percent as a person reads it. */
export const DEFAULT_RATE_PERCENT = 15;

/** 15 -> 0.15. Rounded to 6 places so 8.25 stores as 0.0825, not 0.08250000000000002. */
export function percentToStoredRate(percent: number): number {
  return Number((percent / 100).toFixed(6));
}

/** 0.15 -> 15. */
export function storedRateToPercent(stored: number): number {
  return Number((stored * 100).toFixed(4));
}

/** '15%' for a stored 0.15. */
export function formatStoredRate(stored: number): string {
  return `${storedRateToPercent(stored)}%`;
}

export interface TaxRateForm {
  zoneId: string;
  name: string;
  code: string;
  /** Percent, as typed. */
  rate: number;
}

/** The body POSTed to /tax-rates: the form's percent converted to the stored fraction. */
export function taxRatePayload(form: TaxRateForm): TaxRateForm {
  return { ...form, rate: percentToStoredRate(form.rate) };
}
