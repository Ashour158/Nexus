import { z } from 'zod';

/**
 * `TaxRate.rate` is a FRACTION: 0.15 means 15%. The pricing engine and the invoice
 * issuer read it that way and multiply by 100, and a CHECK constraint holds the same
 * range in the database. Every writer validates with this so the next person to send
 * `15` is told what the unit is instead of "number must be <= 1".
 */
export const RATE_FRACTION_MESSAGE =
  'rate is a fraction between 0 and 1, where 0.15 means 15% (not 15)';

export const rateFraction = z
  .number({ invalid_type_error: RATE_FRACTION_MESSAGE })
  .min(0, RATE_FRACTION_MESSAGE)
  .max(1, RATE_FRACTION_MESSAGE);

/** For writers outside zod (GraphQL resolvers). Throws with the same message. */
export function assertRateFraction(rate: unknown): void {
  const parsed = rateFraction.safeParse(rate);
  if (!parsed.success) throw new Error(RATE_FRACTION_MESSAGE + `; got ${String(rate)}`);
}
