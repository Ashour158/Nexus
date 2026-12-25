import { callInternalService } from '@nexus/service-utils';

// These historical results contain no record IDs on which to reapply sharing.
export async function canReadWorkspace(jwt: { tenantId: string; roles?: string[] }, modules: string[]) {
  if (jwt.roles?.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN')) return true;
  if (!jwt.roles?.length || jwt.roles.includes('READ_ONLY')) return false;
  const result = await callInternalService<{ data?: { allowed: boolean } }>({
    service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
    path: '/api/v1/internal/reporting/field-access', method: 'POST', tenantId: jwt.tenantId,
    body: { modules, roles: jwt.roles },
  });
  return result.data?.allowed === true;
}
