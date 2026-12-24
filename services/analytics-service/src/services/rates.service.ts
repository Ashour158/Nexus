import { Decimal } from 'decimal.js';
import { callInternalService } from '@nexus/service-utils';

const FINANCE_SERVICE_URL = process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002';
const CACHE_TTL_MS = Number(process.env.ANALYTICS_RATES_TTL_MS ?? 10 * 60 * 1000); // 10 min
const FETCH_TIMEOUT_MS = 5_000;

export interface ConvertResult {
  resolved: boolean;
  fxAsOf: string | null;
  /** amount expressed in the tenant base currency */
  baseAmount: number;
  /** the tenant base currency code, e.g. "USD" */
  baseCurrency: string;
}

interface TenantRates {
  baseCurrency: string;
  /** rate map: fromCurrency (uppercased) -> multiplier to convert INTO base currency */
  toBase: Record<string, string>;
  fetchedAt: number;
}

interface FinanceCurrencyRow {
  code?: string;
  isBase?: boolean;
  isActive?: boolean;
}

interface FinanceExchangeRateRow {
  fromCurrency?: string;
  toCurrency?: string;
  rate?: number | string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
}

/**
 * Tiny structured logger. Analytics uses fastify's pino logger elsewhere, but the
 * consumer/projection layer has no request context, so we log to stderr directly
 * and keep it non-fatal. We rate-limit warnings so a finance outage does not spam.
 */
const lastWarnAt = new Map<string, number>();
function warnOnce(key: string, message: string, meta?: Record<string, unknown>): void {
  const now = Date.now();
  const prev = lastWarnAt.get(key) ?? 0;
  if (now - prev < 60_000) return; // at most one warning per key per minute
  lastWarnAt.set(key, now);
  // eslint-disable-next-line no-console
  console.warn(
    JSON.stringify({ level: 'warn', service: 'analytics-service', component: 'rates', message, ...meta })
  );
}

/**
 * Pure conversion: apply an already-resolved rate table to a single amount.
 * Shared by the per-row {@link RatesService.convertToBase} and the batched
 * {@link RatesService.getConverter} so both paths behave identically. Never throws.
 */
function applyRates(
  rates: TenantRates | undefined,
  tenantId: string,
  amount: number,
  currency: string
): ConvertResult {
  const baseCurrency = rates?.baseCurrency ?? '';
  const fxAsOf = rates?.fetchedAt ? new Date(rates.fetchedAt).toISOString() : null;
  const from = currency?.toUpperCase();
  const rate = baseCurrency && from ? (from === baseCurrency ? '1' : rates?.toBase[from]) : null;
  if (!rate || !Number.isFinite(amount)) {
    warnOnce('unresolved:' + tenantId + ':' + from, 'Excluded amount pending conversion', { tenantId, from, baseCurrency });
    return { baseAmount: 0, baseCurrency, fxAsOf, resolved: false };
  }
  return { baseAmount: new Decimal(String(amount)).mul(rate).toDecimalPlaces(['KWD','BHD','OMR','JOD','TND'].includes(baseCurrency) ? 3 : ['JPY','KRW'].includes(baseCurrency) ? 0 : 2).toNumber(), baseCurrency, fxAsOf, resolved: true };

}

export class RatesService {
  private cache = new Map<string, TenantRates>();
  /** de-dupe concurrent fetches for the same tenant */
  private inflight = new Map<string, Promise<TenantRates>>();

  /**
   * Convert `amount` (given in `currency`) into the tenant's base currency.
   * Always resolves — never throws. Flags missing rates explicitly.
   */
  async convertToBase(tenantId: string, amount: number, currency: string): Promise<ConvertResult> {
    const rates = await this.resolveRates(tenantId);
    return applyRates(rates, tenantId, amount, currency);
  }

  /**
   * Resolve the tenant's rate table ONCE and return a synchronous converter for
   * reuse across many rows in a single request/batch.
   *
   * This is the batched alternative to calling {@link convertToBase} per row: a
   * forecast / rebuild path that converts N deals otherwise awaits N times (an
   * N+1 of async hops, each re-reading the cache). Here the FX rates are fetched
   * a single time up front and every subsequent conversion is a pure in-memory
   * lookup keyed by currency — no per-deal await. Behaviour (including the unresolved
   * fallbacks and missing-rate warnings) is identical to `convertToBase`.
   */
  async getConverter(
    tenantId: string
  ): Promise<(amount: number, currency: string) => ConvertResult> {
    const rates = await this.resolveRates(tenantId);
    return (amount: number, currency: string): ConvertResult =>
      applyRates(rates, tenantId, amount, currency);
  }

  /** Load rates, swallowing any error into `undefined` (→ unresolved fallback). Never throws. */
  private async resolveRates(tenantId: string): Promise<TenantRates | undefined> {
    try {
      return await this.getRates(tenantId);
    } catch (err) {
      // getRates is already guarded, but belt-and-suspenders: never propagate.
      warnOnce(`getrates:${tenantId}`, 'Failed to load exchange rates; excluding unresolved amounts', {
        tenantId,
        error: (err as Error)?.message,
      });
      return undefined;
    }
  }

  /** A new read refreshes rates, including newly repaired currency pairs. */
  async snapshot(tenantId: string) {
    this.cache.delete(tenantId);
    return this.getRates(tenantId);
  }

  /** Returns cached rates when fresh; otherwise fetches (de-duped) from finance. */
  private async getRates(tenantId: string): Promise<TenantRates> {
    const cached = this.cache.get(tenantId);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return cached;
    }

    const existing = this.inflight.get(tenantId);
    if (existing) return existing;

    const promise = this.fetchRates(tenantId)
      .then((rates) => {
        this.cache.set(tenantId, rates);
        return rates;
      })
      .finally(() => {
        this.inflight.delete(tenantId);
      });

    this.inflight.set(tenantId, promise);
    return promise;
  }

  private async fetchRates(tenantId: string): Promise<TenantRates> {
    const fallback: TenantRates = { baseCurrency: '', toBase: {}, fetchedAt: 0 };

    try {
      const [currencies, exchangeRates] = await Promise.all([
        this.fetchJson<FinanceCurrencyRow[]>(`/api/v1/internal/rates/currencies`, tenantId),
        this.fetchJson<FinanceExchangeRateRow[]>(`/api/v1/internal/rates/exchange-rates`, tenantId),
      ]);

      const baseCurrency =
        currencies.find((c) => c?.isBase && c.isActive !== false)?.code?.toUpperCase() ?? '';

      const toBase: Record<string, string> = {};
      const now = Date.now();
      // Keep the most recent effective rate per fromCurrency that targets the base.
      const seenAt: Record<string, number> = {};
      for (const r of exchangeRates) {
        const to = (r?.toCurrency ?? '').toUpperCase();
        const fromC = (r?.fromCurrency ?? '').toUpperCase();
        if (!fromC || to !== baseCurrency) continue;
        const rate = Number(r?.rate);
        if (!Number.isFinite(rate) || rate <= 0) continue;
        // Respect effective window when provided.
        const effFrom = r?.effectiveFrom ? Date.parse(r.effectiveFrom) : Number.NEGATIVE_INFINITY;
        const effTo = r?.effectiveTo ? Date.parse(r.effectiveTo) : Number.POSITIVE_INFINITY;
        if (Number.isFinite(effFrom) && effFrom > now) continue;
        if (Number.isFinite(effTo) && effTo < now) continue;
        const effRank = Number.isFinite(effFrom) ? effFrom : 0;
        if (seenAt[fromC] === undefined || effRank >= seenAt[fromC]) {
          toBase[fromC] = String(r.rate);
          seenAt[fromC] = effRank;
        }
      }

      return { baseCurrency, toBase, fetchedAt: Date.now() };
    } catch (err) {
      warnOnce(`fetch:${tenantId}`, 'finance-service rates fetch failed; using fallback', {
        tenantId,
        financeUrl: FINANCE_SERVICE_URL,
        error: (err as Error)?.message,
      });

      return fallback;
    }
  }

  private async fetchJson<T>(path: string, tenantId: string): Promise<T> {
    // The internal rates surface, with the service token. The user route this
    // used to call requires a JWT, so every request was 401'd and the catch in

    const body = await callInternalService<{ success?: boolean; data?: T } | T>({
      service: 'finance-service',
      baseUrl: FINANCE_SERVICE_URL,
      path,
      method: 'GET',
      tenantId,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    if (body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)) {
      return (body as { data: T }).data;
    }
    return body as T;
  }
}

/** Shared singleton so the in-memory cache is reused across all projections. */
export const ratesService = new RatesService();
