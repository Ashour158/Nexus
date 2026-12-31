import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { ClickHouseClient } from '@clickhouse/client';
import { rebuildDealBaseline } from '../services/deal-baseline.js';
import { reconcileLedgers } from '../services/ledger-reconciliation.js';

export async function registerAdminRoutes(app: FastifyInstance, clickhouse: ClickHouseClient) {
  const crmUrl = process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001';
  const serviceToken = process.env.INTERNAL_SERVICE_TOKEN ?? '';
  const active = new Set<string>();
  for (const method of ['GET', 'POST'] as const) {
    app.route({
      method, url: '/api/v1/analytics/admin/ledgers',
      preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE),
      async handler(request, reply) {
        const { tenantId } = request.user as JwtPayload;
        if (!tenantId) return reply.code(403).send({ success: false });
        const repair = method === 'POST';
        if (repair && request.headers['x-confirm-reconciliation'] !== 'ledgers') {
          return reply.code(400).send({ success: false });
        }
        reply.header('Cache-Control', 'no-store');
        if (active.has(tenantId)) return reply.code(409).send({ success: false });
        active.add(tenantId);
        try {
          // A tenant with no historical rows must still fail preflight when
          // the ClickHouse migration is absent or the legacy projection remains.
          // ClickHouse formats tuple(a, b) as (a, b) in system.tables on some versions.
          // Match the ordered pair, so a view with the old clock precedence still fails.
          const migration = await clickhouse.query({
            format: 'JSONEachRow',
            query: `SELECT
              (SELECT count() FROM system.columns WHERE database = currentDatabase()
                AND table IN ('order_events','contact_events') AND name IN ('ledger_ms','ledger_us') AND type='Int64') AS clocks,
              (SELECT count() FROM system.columns WHERE database = currentDatabase()
                AND table='order_events' AND name IN ('total','base_amount') AND replaceAll(type, ' ', '')='Decimal(38,3)') AS amounts,
              (SELECT count() FROM system.tables WHERE database = currentDatabase() AND name='contacts_summary'
                AND engine='View' AND position(replaceAll(create_table_query, ' ', ''), '(ledger_us,ledger_ms)') > 0) AS summary`,
          });
          const [schema] = await migration.json<{ clocks: string; amounts: string; summary: string }>();
          if (Number(schema?.clocks) !== 4 || Number(schema?.amounts) !== 2 || Number(schema?.summary) !== 1) {
            throw new Error('Reporting migration incomplete');
          }
          const data = await reconcileLedgers(clickhouse, tenantId, repair);
          if (repair || data.mismatches || data.stalled) {
            request.log.info({ tenantId, repair, ...data }, 'Reporting source reconciliation');
          }
          return reply.send({ success: true, data: { ...data, tenantId, revision: 3 } });
        } catch (err) {
          request.log.error({ tenantId, err }, 'Reporting source check failed');
          return reply.code(503).send({ success: false, error: { code: 'LEDGER_CHECK_FAILED', requestId: request.id } });
        } finally {
          active.delete(tenantId);
        }
      },
    });
  }


  app.post(
    '/api/v1/analytics/admin/rebuild',
    { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
    async (request, reply) => {
      const { tenantId } = request.user as JwtPayload;
      try {
        const data = await rebuildDealBaseline(clickhouse, tenantId, async (cursor) => {
          const url = new URL('/api/v1/internal/reporting/deals', crmUrl);
          url.searchParams.set('limit', '5000');
          url.searchParams.set('includeDeleted', 'true');
          if (cursor) url.searchParams.set('cursor', cursor);
          const res = await fetch(url, {
            headers: { 'x-service-token': serviceToken, 'x-tenant-id': tenantId },
          });
          if (!res.ok) throw new Error(`CRM reporting returned ${res.status}`);
          return res.json();
        });
        if (data.mismatches) {
          request.log.error({ tenantId, ...data }, 'Analytics deal reconciliation failed');
          return reply.code(409).send({
            success: false, data,
            error: { code: 'DEAL_RECONCILIATION_FAILED', message: 'Projected deals differ from CRM', requestId: request.id },
          });
        }
        return reply.send({ success: true, data });
      } catch (err) {
        request.log.error({ err, tenantId }, 'Analytics deal rebuild failed');
        return reply.code(502).send({
          success: false,
          error: { code: 'DEAL_REBUILD_FAILED', message: 'Unable to rebuild and verify CRM deals', requestId: request.id },
        });
      }
    }
  );
}
