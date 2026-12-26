export type AttributionModel = 'last' | 'first' | 'linear';

// Keep exact source precision for full credits. For splits, work in minor units
// and give any leftover units to the earliest campaigns, in receipt order.
function minorDigits(currency: string) {
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

function decimal(units: bigint, scale: number) {
  const digits = units.toString().padStart(scale + 1, '0');
  return scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits;
}

export function allocate(model: AttributionModel, winner: string, touches: unknown, amount: string, currency: string) {
  if (model === 'last') return [{ campaignId: winner, amount }];
  // Never infer a first touch from a mutable member record or from an old win.
  if (!Array.isArray(touches) || touches[0] !== winner ||
      !touches.every(t => typeof t === 'string' && t.length > 0)) return [];
  const campaigns = [...new Set<string>([...touches].reverse())];
  if (model === 'first') return [{ campaignId: campaigns[0]!, amount }];
  const [whole, fraction = ''] = amount.split('.');
  const scale = minorDigits(currency);
  if (/[1-9]/.test(fraction.slice(scale))) return [];
  const units = BigInt(whole + fraction.slice(0, scale).padEnd(scale, '0'));
  const count = BigInt(campaigns.length);
  return campaigns.map((campaignId, index) => ({
    campaignId,
    amount: decimal(units / count + (BigInt(index) < units % count ? 1n : 0n), scale),
  }));
}

export function totals(rows: Array<{ amount: string; currency: string }>) {
  const sums = new Map<string, { units: bigint; scale: number }>();
  for (const { amount, currency } of rows) {
    const [whole, fraction = ''] = amount.split('.');
    const prior = sums.get(currency) ?? { units: 0n, scale: 0 };
    const scale = Math.max(prior.scale, fraction.length);
    const units = prior.units * 10n ** BigInt(scale - prior.scale) + BigInt(whole + fraction.padEnd(scale, '0'));
    sums.set(currency, { units, scale });
  }
  const byCurrency = Object.fromEntries([...sums].map(([code, sum]) => [code, decimal(sum.units, sum.scale)]));
  const currency = sums.size > 1 ? 'MIXED' : rows[0]?.currency ?? 'USD';
  return { byCurrency, currency, revenue: sums.size > 1 ? null : Number(byCurrency[currency] ?? 0) };
}
