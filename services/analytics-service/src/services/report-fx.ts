import { Decimal } from 'decimal.js';
import { ratesService } from './rates.service.js';

/** Apply one current, tenant-specific rate snapshot to original amounts on
 * every read. A repaired pair therefore updates history without a Kafka replay.
 * All values are bound parameters. The amount column comes from the catalog. */
export async function reportFx(tenantId: string) {
  const snapshot = await ratesService.snapshot(tenantId);
  const { baseCurrency, fetchedAt } = snapshot;
  const metadata = { baseCurrency: baseCurrency || null, fxAsOf: fetchedAt ? new Date(fetchedAt).toISOString() : null };
  const params: Record<string, string> = {};
  const entries = baseCurrency ? Object.entries({ ...snapshot.toBase, [baseCurrency]: '1' }) : [];
  const branches = entries.map(([currency, rate], index) => {
    const key = 'fxCode' + index;
    const value = 'fxRate' + index;
    params[key] = currency;
    params[value] = new Decimal(rate).toFixed(10);
    return 'currency = {' + key + ':String}, toDecimal128({' + value + ':String},10)';
  });
  const factor = branches.length ? 'multiIf(' + branches.join(', ') + ', NULL)' : 'CAST(NULL AS Nullable(Decimal(38,10)))';
  const amount = (col = 'amount') => {
    if (!['amount','total','mrr'].includes(col)) throw new Error('Unknown FX measure');
    const scale = ['KWD','BHD','OMR','JOD','TND'].includes(baseCurrency) ? 3 : ['JPY','KRW'].includes(baseCurrency) ? 0 : 2;
    return 'round(toDecimal128(' + col + ',3) * ' + factor + ', ' + scale + ')';
  };
  return { metadata, params, amount };
}
