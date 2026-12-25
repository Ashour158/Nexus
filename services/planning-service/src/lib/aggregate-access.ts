import { callInternalService, NexusError, PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { FastifyRequest } from 'fastify';

// Event-based rollups contain no deal IDs with which to enforce sharing.
// Restricted readers use the per-record CRM forecast or the scoped ledger.
export const workspaceForecast = [
  requirePermission(PERMISSIONS.SETTINGS.READ),
  requirePermission('deals:read:all'),
  async (request: FastifyRequest) => {
    const jwt = (request as unknown as { user: JwtPayload }).user;
    if (jwt.roles?.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN')) return;
    if (jwt.roles?.length) {
      const policy = await callInternalService<{ data?: { allowed: boolean } }>({
        service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
        path: '/api/v1/internal/reporting/field-access', method: 'POST', tenantId: jwt.tenantId,
        body: { modules: ['deal'], roles: jwt.roles },
      });
      if (policy.data?.allowed === true) return;
    }
    throw new NexusError('FORBIDDEN', 'Workspace totals require unrestricted deal access.', 403);
  },
];
