import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import { callInternalService } from '@nexus/service-utils';
const Decimal = Prisma.Decimal;

const FINANCE_SERVICE_URL = process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002';
const CACHE_TTL_MS = Number(process.env.CRM_RATES_TTL_MS ?? 10 * 60 * 1000); // 10 min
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
  evidence: Record<string, { rate: string; source: string | null; effectiveFrom: string | null; effectiveTo: string | null }>;
  refreshAt: number;
  fetchedAt: number;
}

interface FinanceCurrencyRow {
  code?: string;
  isBase?: boolean;
  isActive?: boolean;
}

interface FinanceExchangeRateRow {
  source?: string;
  fromCurrency?: string;
  toCurrency?: string;
  rate?: number | string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
}

/** Rate-limited stderr warn so a finance outage does not spam logs. */
const lastWarnAt = new Map<string, number>();
function warnOnce(key: string, message: string, meta?: Record<string, unknown>): void {
  const now = Date.now();
  const prev = lastWarnAt.get(key) ?? 0;
  if (now - prev < 60_000) return; // at most one warning per key per minute
  lastWarnAt.set(key, now);
  // eslint-disable-next-line no-console
  console.warn(
    JSON.stringify({ level: 'warn', service: 'crm-service', component: 'currency', message, ...meta })
  );
}

export class RatesService {
  private cache = new Map<string, TenantRates>();
  /** de-dupe concurrent fetches for the same tenant */
  private inflight = new Map<string, Promise<TenantRates>>();


  async getBaseCurrency(tenantId: string): Promise<string> {
    return (await this.getRates(tenantId)).baseCurrency;
  }

  async convertToBase(tenantId: string, amount: number, currency: string, snapshot?: TenantRates): Promise<ConvertResult> {
    const rates = snapshot ?? await this.getRates(tenantId);
    const baseCurrency = rates?.baseCurrency ?? '';
    const fxAsOf = rates?.fetchedAt ? new Date(rates.fetchedAt).toISOString() : null;
    const from = currency?.toUpperCase();
    const rate = baseCurrency && from ? (from === baseCurrency ? '1' : rates?.toBase[from]) : null;
    if (!rate || !Number.isFinite(amount)) {
      warnOnce('unresolved:' + tenantId + ':' + from, 'Excluded amount pending conversion', { tenantId, from, baseCurrency });
      return { baseAmount: 0, baseCurrency, fxAsOf, resolved: false };
    }
    return { baseAmount: new Decimal(String(amount)).mul(rate).toDecimalPlaces(['KWD','BHD','OMR','JOD','TND'].includes(baseCurrency)?3:['JPY','KRW'].includes(baseCurrency)?0:2).toNumber(), baseCurrency, fxAsOf, resolved: true };
  }

  /** A new read refreshes rates, including newly repaired currency pairs. */
  async snapshot(tenantId: string) {
    this.cache.delete(tenantId);
    return this.getRates(tenantId);
  }

  /** Returns cached rates when fresh; otherwise fetches (de-duped) from finance. */
  private async getRates(tenantId: string): Promise<TenantRates> {
    const cached = this.cache.get(tenantId);
    if (cached && Date.now() < cached.refreshAt) {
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
    const fallback: TenantRates = { baseCurrency: '', toBase: {}, evidence: {}, fetchedAt: 0, refreshAt: 0 };

    try {
      const [currencies, exchangeRates] = await Promise.all([
        this.fetchJson<FinanceCurrencyRow[]>(`/api/v1/internal/rates/currencies`, tenantId),
        this.fetchJson<FinanceExchangeRateRow[]>(`/api/v1/internal/rates/exchange-rates`, tenantId),
      ]);

      const baseCurrency =
        currencies.find((c) => c?.isBase && c.isActive !== false)?.code?.toUpperCase() ?? '';

      const toBase: Record<string, string> = {};
      const evidence: TenantRates['evidence'] = {};
      const now = Date.now();
      let refreshAt = now + CACHE_TTL_MS;
      const seenAt: Record<string, number> = {};
      for (const r of exchangeRates) {
        const to = (r?.toCurrency ?? '').toUpperCase();
        const fromC = (r?.fromCurrency ?? '').toUpperCase();
        if (!/^[A-Z]{3}$/.test(fromC) || to !== baseCurrency || fromC === baseCurrency) continue;
        const rate = Number(r?.rate);
        if (!Number.isFinite(rate) || rate <= 0) continue;
        const effFrom = r?.effectiveFrom ? Date.parse(r.effectiveFrom) : Number.NEGATIVE_INFINITY;
        const effTo = r?.effectiveTo ? Date.parse(r.effectiveTo) : Number.POSITIVE_INFINITY;
        if (Number.isNaN(effFrom) || Number.isNaN(effTo) || effFrom >= effTo || effTo <= now) continue;
        // A cache hit must never cross an exchange rate validity boundary.
        if (effFrom > now) {
          refreshAt = Math.min(refreshAt, effFrom);
          continue;
        }
        refreshAt = Math.min(refreshAt, effTo);
        const effRank = Number.isFinite(effFrom) ? effFrom : 0;
        if (seenAt[fromC] === undefined || effRank >= seenAt[fromC]) {
          toBase[fromC] = String(r.rate);
          evidence[fromC] = {
            rate: String(r.rate), source: r.source ?? null,
            effectiveFrom: Number.isFinite(effFrom) ? new Date(effFrom).toISOString() : null,
            effectiveTo: Number.isFinite(effTo) ? new Date(effTo).toISOString() : null,
          };
          seenAt[fromC] = effRank;
        }
      }

      return { baseCurrency, toBase, fetchedAt: now, refreshAt, evidence };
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

/** Shared singleton so the in-memory cache is reused across all requests. */
export const ratesService = new RatesService();
