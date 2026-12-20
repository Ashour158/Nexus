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
  close_month?: string;
  forecast_category?: string | null;
}

/**
 * Open-pipeline forecast categories (spec B7). CLOSED is intentionally excluded
 * from the open-pipeline breakdown; deals whose latest category is CLOSED are
 * dropped. Empty/unknown categories (old events that predate the column) are
 * treated as PIPELINE so nothing silently disappears from the roll-up.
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
          FROM deal_events
          WHERE tenant_id = {tenantId:String}
            AND occurred_at >= now() - INTERVAL 12 MONTH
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
      // Resolve the LATEST state per deal across ALL event types (not just
      // deal.created), then keep only deals whose latest status is neither won
      // nor lost — i.e. genuinely open pipeline.
      //
      //  - amount:              last NON-ZERO amount (created/won/lost carry the
      //                         real amount; stage-change rows are stored as 0,
      //                         so we skip them via argMaxIf on `amount != 0`).
      //  - probability:         latest explicit probability (0-100), including an
      //                         explicit 0% when `probability_set = 1`. Matches
      //                         crm-service effectiveProbability() and
      //                         reporting-service (missing probability → 0).
      //  - expected_close_date: latest non-empty expected closing date (YYYY-MM-DD)
      //                         used for monthly forecast bucketing (YYYY-MM);
      //                         legacy rows without expected_close_date fall back
      //                         to their most recent activity month.
      const fx = await reportFx(tenantId);
      const res = await client.query({
        query: `
          SELECT
            deal_id,
            argMaxIf(ifNull(${fx.amount()}, 0), occurred_at, amount != 0) AS converted,
            argMaxIf(isNull(${fx.amount()}), occurred_at, amount != 0) AS excluded,
            argMaxIf(probability, occurred_at, probability_set = 1 OR probability != 0) AS probability,
            max(probability_set) AS has_explicit_probability,
            argMax(owner_id, occurred_at) AS owner_id,
            argMaxIf(forecast_category, occurred_at, forecast_category != '') AS forecast_category,
            argMaxIf(expected_close_date, occurred_at, expected_close_date != '') AS expected_close_date,
            toStartOfMonth(max(occurred_at)) AS close_month
          FROM deal_events
          WHERE tenant_id = {tenantId:String}
          GROUP BY deal_id
          HAVING argMax(event_type, occurred_at) NOT IN ('deal.won', 'deal.lost')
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

      for (const deal of deals) {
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
          : (deal.close_month ?? 'unknown');
        byMonth[month] = byMonth[month] ?? {
          weighted: new Decimal(0),
          total: new Decimal(0),
        };
        byMonth[month].weighted = byMonth[month].weighted.plus(weighted);
        byMonth[month].total = byMonth[month].total.plus(amount);

        // ── Forecast-category breakdown ──────────────────────────────────────
        // Resolve the deal's LATEST forecast_category (argMaxIf already skipped
        // empty rows in SQL). Normalize: empty / unknown / legacy-PIPELINE → the
        // PIPELINE bucket so no open deal is silently dropped. An explicit CLOSED
        // on a still-open deal is a data inconsistency — excluded from the open
        // breakdown per spec (won/lost are already filtered out by status above).
        const rawCategory = String(deal.forecast_category ?? '').trim().toUpperCase();
        if (rawCategory !== 'CLOSED') {
          const category: ForecastCategory =
            rawCategory === 'COMMIT' || rawCategory === 'BEST_CASE'
              ? rawCategory
              : 'PIPELINE';
          byCategory[category].weighted = byCategory[category].weighted.plus(weighted);
          byCategory[category].total = byCategory[category].total.plus(amount);
          byCategory[category].dealCount += 1;
        }
      }

      return {
        ...fx.metadata,
        excludedCount: deals.filter(row => Number(row.excluded) === 1).length,
        weightedPipeline: weightedPipeline.toFixed(2),
        totalPipeline: totalPipeline.toFixed(2),
        winRatePct: Number(winRate.mul(100).toFixed(2)),
        winRate: Number(winRate.mul(100).toFixed(2)),
        forecastByMonth: Object.entries(byMonth)
          .map(([month, values]) => ({
            month,
            weighted: values.weighted.toFixed(2),
            total: values.total.toFixed(2),
          }))
          .sort((a, b) => a.month.localeCompare(b.month)),
        forecastByCategory: FORECAST_CATEGORIES.map((category) => ({
          category,
          weighted: byCategory[category].weighted.toFixed(2),
          total: byCategory[category].total.toFixed(2),
          dealCount: byCategory[category].dealCount,
        })),
      };
    },
  };
}
