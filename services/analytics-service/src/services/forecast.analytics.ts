import { dealRecords } from './deal-state.js';
import { reportFx } from './report-fx.js';
import type { ClickHouseClient } from '@clickhouse/client';
import { Decimal } from 'decimal.js';

interface DealEventRow {
  deal_id: string;
  converted?: string | number;
  excluded?: number;
  amount: string | number | null;
  probability: string | number | null;
  has_explicit_probability?: number | string;
  event_type: string;
  owner_id: string;
  occurred_at: string;
  expected_close_date?: string | null;
  expected_close_date_set?: number | string;
  status?: string;
  close_month?: string;
  forecast_category?: string | null;
}

/**
 * Only open pipeline categories are forecastable. An empty legacy category
 * predating the column is treated as PIPELINE.
 */
export type ForecastCategory = 'COMMIT' | 'BEST_CASE' | 'PIPELINE';
const FORECAST_CATEGORIES: ForecastCategory[] = ['COMMIT', 'BEST_CASE', 'PIPELINE'];

export interface ForecastCategoryBreakdown {
  category: ForecastCategory;
  weighted: string;
  total: string;
  dealCount: number;
}

export interface ForecastData {
  baseCurrency: string | null;
  fxAsOf: string | null;
  excludedCount: number;
  weightedPipeline: string;
  totalPipeline: string;
  /** Percentage on the 0-100 scale. */
  winRatePct: number;
  /** Compatibility alias, also on the 0-100 scale. */
  winRate: number;
  forecastByMonth: Array<{
    month: string;
    weighted: string;
    total: string;
  }>;
  forecastByCategory: ForecastCategoryBreakdown[];
}

export function createForecastAnalyticsService(client: ClickHouseClient) {
  return {
    async getWeightedPipeline(tenantId: string): Promise<ForecastData> {
      // ── Real win rate (won / (won + lost)) over the trailing window ───────
      // Reported as a standalone KPI (`winRatePct` / `winRate`); never applied
      // as a fallback to open deals whose probability is explicitly 0% or unset.
      const winRateResult = await client.query({
        query: `
          SELECT
            countIf(event_type = 'deal.won') AS won,
            countIf(event_type IN ('deal.won', 'deal.lost')) AS total
          FROM ${dealRecords('closed')}
          WHERE occurred_at >= now() - INTERVAL 12 MONTH
        `,
        format: 'JSONEachRow',
        query_params: { tenantId },
      });
      const [winRow] = await winRateResult.json<{ won: number; total: number }>();
      const hasWinRate = Boolean(winRow && winRow.total > 0);
      const winRate = hasWinRate
        ? new Decimal(winRow.won).div(winRow.total)
        : new Decimal(0);

      // ── Open weighted pipeline ────────────────────────────────────────────
      // Apply current tenant FX after selecting one monetary snapshot per
      // visible open deal. Missing rates stay visible in excludedCount.
      const fx = await reportFx(tenantId);
      const code = fx.metadata.baseCurrency ?? '';
      const digits = ['KWD','BHD','OMR','JOD','TND'].includes(code) ? 3 : ['JPY','KRW'].includes(code) ? 0 : 2;
      const res = await client.query({
        query: `
          SELECT
            deal_id,
            ifNull(${fx.amount()}, 0) AS converted,
            isNull(${fx.amount()}) AS excluded,
            probability, has_explicit_probability, owner_id,
            status, forecast_category, expected_close_date, expected_close_date_set,
            toStartOfMonth(occurred_at) AS close_month
          FROM ${dealRecords('open')}
        `,
        format: 'JSONEachRow',
        query_params: { tenantId, ...fx.params },
      });
      const deals = await res.json<DealEventRow>();

      let weightedPipeline = new Decimal(0);
      let totalPipeline = new Decimal(0);
      const byMonth: Record<string, { weighted: Decimal; total: Decimal }> = {};
      // Weighted-pipeline broken down by forecast category (spec B7). Seeded with
      // all open categories so the response shape is stable even for empty buckets.
      const byCategory: Record<
        ForecastCategory,
        { weighted: Decimal; total: Decimal; dealCount: number }
      > = {
        COMMIT: { weighted: new Decimal(0), total: new Decimal(0), dealCount: 0 },
        BEST_CASE: { weighted: new Decimal(0), total: new Decimal(0), dealCount: 0 },
        PIPELINE: { weighted: new Decimal(0), total: new Decimal(0), dealCount: 0 },
      };

      let excludedCount = 0;
      for (const deal of deals) {
        const category = deal.forecast_category || 'PIPELINE';
        if (deal.status && deal.status !== 'OPEN') continue;
        if (category !== 'PIPELINE' && category !== 'COMMIT' && category !== 'BEST_CASE') continue;
        if (Number(deal.excluded) === 1) excludedCount++;
        const amount = new Decimal(deal.converted ?? deal.amount ?? 0);
        // Canonical probability rule shared with crm-service & reporting-service:
        // explicit 0..100 probability (including 0%) is clamped and used directly;
        // unset probability defaults to 0 (never silently invented from winRate).
        const rawProbability = Number(deal.probability ?? 0);
        const hasExplicitProbability = Number(deal.has_explicit_probability ?? 0) === 1;
        const clampedProbability = Number.isFinite(rawProbability)
          ? Math.max(0, Math.min(100, rawProbability))
          : 0;
        const probability =
          hasExplicitProbability || clampedProbability > 0
            ? new Decimal(clampedProbability).div(100)
            : new Decimal(0);
        const weighted = amount.mul(probability);
        weightedPipeline = weightedPipeline.plus(weighted);
        totalPipeline = totalPipeline.plus(amount);
        const expectedCloseDate = String(deal.expected_close_date ?? '').trim();
        const month = /^\d{4}-\d{2}/.test(expectedCloseDate)
          ? expectedCloseDate.slice(0, 7)
          : Number(deal.expected_close_date_set) === 1
            ? 'Unscheduled'
            : (deal.close_month?.slice(0, 7) || 'unknown');
        byMonth[month] = byMonth[month] ?? {
          weighted: new Decimal(0),
          total: new Decimal(0),
        };
        byMonth[month].weighted = byMonth[month].weighted.plus(weighted);
        byMonth[month].total = byMonth[month].total.plus(amount);

        byCategory[category].weighted = byCategory[category].weighted.plus(weighted);
        byCategory[category].total = byCategory[category].total.plus(amount);
        byCategory[category].dealCount += 1;
      }

      return {
        ...fx.metadata,
        excludedCount,
        weightedPipeline: weightedPipeline.toFixed(digits),
        totalPipeline: totalPipeline.toFixed(digits),
        winRatePct: Number(winRate.mul(100).toFixed(2)),
        winRate: Number(winRate.mul(100).toFixed(2)),
        forecastByMonth: Object.entries(byMonth)
          .map(([month, values]) => ({
            month,
            weighted: values.weighted.toFixed(digits),
            total: values.total.toFixed(digits),
          }))
          .sort((a, b) => a.month.localeCompare(b.month)),
        forecastByCategory: FORECAST_CATEGORIES.map((category) => ({
          category,
          weighted: byCategory[category].weighted.toFixed(digits),
          total: byCategory[category].total.toFixed(digits),
          dealCount: byCategory[category].dealCount,
        })),
      };
    },
  };
}
