import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerInternalRoutes } from './internal.routes.js';

it.each([
  ['renewalOwnersOnly', 'contracts:read'],
  ['approvalOwnersOnly', 'approvals:decide'],
])('limits %s to active users with local %s grants', async (flag, permission) => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture-only');
  const app = Fastify();
  const findMany = vi.fn().mockResolvedValue(['t', 'elsewhere'].map(tenantId => ({
    id: tenantId, userRoles: [{ role: { tenantId, name: 'custom', permissions: [permission] } }],
  })));
  try {
    await registerInternalRoutes(app, { user: { findMany } } as never);
    const response = await app.inject({ method: 'POST', url: '/api/v1/internal/statement-names',
      headers: { 'x-service-token': 'fixture-only', 'x-tenant-id': 't' },
      payload: { ids: ['t', 'elsewhere'], [flag]: true } });
    expect(response.json()).toEqual({ success: true, data: [{ id: 't', eligible: true }] });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 't', isActive: true, tenant: { isActive: true }, id: { in: ['t','elsewhere'] } },
    }));
  } finally { vi.unstubAllEnvs(); await app.close(); }
});
