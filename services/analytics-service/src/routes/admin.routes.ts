import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { ClickHouseClient } from '@clickhouse/client';
import { rebuildDealBaseline } from '../services/deal-baseline.js';

export async function registerAdminRoutes(app: FastifyInstance, clickhouse: ClickHouseClient) {
  const crmUrl = process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001';
  const serviceToken = process.env.INTERNAL_SERVICE_TOKEN ?? '';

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
