import { dealRecords } from './deal-state.js';
import { reportFx } from './report-fx.js';
import type { ClickHouseClient } from '@clickhouse/client';

/**
 * Pipeline analytics from `deal_events` (ClickHouse).
 * `stageName` in funnel rows is intentionally blank — the web app resolves labels via crm-service using `stageId`.
 */
export function createPipelineAnalyticsService(client: ClickHouseClient) {
  return {
    async getPipelineSummary(
      tenantId: string,
      pipelineId?: string
    ): Promise<{
      baseCurrency: string | null; fxAsOf: string | null; excludedCount: number;
      totalDeals: number;
      totalValue: number;
      avgDealSize: number;
      avgDaysInPipeline: number;
    }> {
      const filter = pipelineId ? `AND pipeline_id = {pipelineId:String}` : '';
      const params = pipelineId ? { tenantId, pipelineId } : { tenantId };
      const fx = await reportFx(tenantId);
      const res = await client.query({
        query: `
          SELECT
            count() AS totalDeals,
            sum(ifNull(${fx.amount()}, 0)) AS totalValue,
            countIf(isNull(${fx.amount()})) AS excludedCount,
            ifNull(avg(${fx.amount()}), 0) AS avgDealSize,
            ifNull(avgOrNull(dateDiff('day', created_at, occurred_at)), 0) AS avgDaysInPipeline
          FROM ${dealRecords('closed')}
          WHERE created_at > toDateTime(0) ${filter}
        `,
        format: 'JSONEachRow',
        query_params: { ...params, ...fx.params },
      });
      const row = ((await res.json()) as Array<Record<string, string | number>>)[0] ?? {};
      return {
        ...fx.metadata, excludedCount: Number(row.excludedCount ?? 0),
        totalDeals: Number(row.totalDeals ?? 0),
        totalValue: Number(row.totalValue ?? 0),
        avgDealSize: Number(row.avgDealSize ?? 0),
        avgDaysInPipeline: Number(row.avgDaysInPipeline ?? 0),
      };
    },

    async getFunnelConversion(
      tenantId: string,
      period: { from: string; to: string }
    ): Promise<
      Array<{
        stageId: string;
        stageName: string;
        count: number;
        value: number;
        conversionRate: number;
      }>
    > {
      const fx = await reportFx(tenantId);
      const res = await client.query({
        query: `
          -- Carry forward the amount as of each visit (including snapshots
          -- before the reporting period), then count each deal once per stage.
          WITH visits AS (
            SELECT deal_id, stage_id, occurred_at, deal_version,
              argMaxIf(tuple(amount, currency), tuple(occurred_at, deal_version),
                amount_set = 1 AND event_type IN ('deal.created', 'deal.updated'))
                OVER (PARTITION BY deal_id ORDER BY occurred_at, deal_version) AS money
            FROM deal_events
            WHERE tenant_id = {tenantId:String} AND deal_id != ''
              AND occurred_at <= parseDateTime64BestEffort({to:String})
              AND event_type IN ('deal.created', 'deal.updated', 'deal.stage_changed', 'deal.reopened')
          )
          SELECT stage_id AS stageId, count() AS count, sum(${fx.amount()}) AS value
          FROM (
            SELECT stage_id, deal_id,
              argMax(money.1, tuple(occurred_at, deal_version)) AS amount,
              argMax(money.2, tuple(occurred_at, deal_version)) AS currency
            FROM visits
            WHERE stage_id != '' AND occurred_at >= parseDateTime64BestEffort({from:String})
            GROUP BY stage_id, deal_id
          )
          GROUP BY stage_id
          ORDER BY count DESC
        `,
        format: 'JSONEachRow',
        query_params: { tenantId, from: period.from, to: period.to, ...fx.params },
      });
      const rows = (await res.json()) as Array<Record<string, string | number>>;
      const max = Math.max(1, ...rows.map((r) => Number(r.count ?? 0)));
      return rows.map((r) => ({
        stageId: String(r.stageId ?? ''),
        stageName: '',
        count: Number(r.count ?? 0),
        value: Number(r.value ?? 0),
        conversionRate: (Number(r.count ?? 0) / max) * 100,
      }));
    },

    async getDealVelocity(
      tenantId: string,
      period: { from: string; to: string }
    ): Promise<{ avgDaysToClose: number; avgDaysPerStage: Record<string, number> }> {
      const res = await client.query({
        query: `
          WITH stage_entries AS (
            SELECT
              deal_id,
              stage_id,
              occurred_at AS entered_at,
              lead(occurred_at) OVER (PARTITION BY deal_id ORDER BY occurred_at ASC) AS exited_at
            FROM deal_events
            WHERE tenant_id = {tenantId:String}
              AND occurred_at >= parseDateTime64BestEffort({from:String})
              AND occurred_at <= parseDateTime64BestEffort({to:String})
              AND event_type IN ('deal.created', 'deal.stage_changed', 'deal.won', 'deal.lost')
          )
          SELECT
            stage_id AS stageId,
            avg(dateDiff('hour', entered_at, exited_at)) / 24.0 AS avgDays
          FROM stage_entries
          WHERE exited_at IS NOT NULL AND exited_at != entered_at
          GROUP BY stage_id
        `,
        format: 'JSONEachRow',
        query_params: { tenantId, from: period.from, to: period.to },
      });
      const rows = (await res.json()) as Array<Record<string, string | number>>;
      const avgDaysPerStage: Record<string, number> = {};
      let sumClose = 0;
      let nClose = 0;
      rows.forEach((r) => {
        const sid = String(r.stageId ?? '');
        const d = Number(r.avgDays ?? 0);
        avgDaysPerStage[sid] = d;
        sumClose += d;
        nClose += 1;
      });
      return {
        avgDaysToClose: nClose > 0 ? sumClose / nClose : 0,
        avgDaysPerStage,
      };
    },
  };
}
