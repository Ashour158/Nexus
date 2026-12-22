import { callInternalService } from './internal-client.js';
import { NexusError } from './errors.js';

// Operator-owned Auth.TenantEntitlement is the platform plan. Billing.Plan is
// the tenant's own customer catalogue and must never unlock Nexus capabilities.
export const commercialServices = ['crm-service', 'finance-service', 'workflow-service', 'chatbot-service'] as const;
type Service = typeof commercialServices[number];
type Policy = {
  tenants: Set<string>;
  plans: Map<string, Set<Service>>;
};
type LoadPlan = (tenantId: string) => Promise<{ plan: string; enabled: boolean } | null>;

function validLabel(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 160;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseCommercialPolicy(raw?: string): Policy | null {
  if (!raw?.trim()) return null;
  const invalid = new Error('Invalid NEXUS_COMMERCIAL_POLICY_JSON. Supply tenants and plans with known service IDs.');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid; }
  if (!object(value) || Object.keys(value).length !== 2 || !Array.isArray(value.tenants) ||
      value.tenants.length === 0 || !value.tenants.every(validLabel) ||
      (value.tenants.includes('*') && value.tenants.length !== 1) || !object(value.plans)) throw invalid;
  const plans = new Map<string, Set<Service>>();
  for (const [name, services] of Object.entries(value.plans)) {
    if (!validLabel(name) || !Array.isArray(services) ||
        !services.every(item => commercialServices.includes(item))) throw invalid;
    plans.set(name, new Set(services));
  }
  if (plans.size === 0) throw invalid;
  return { tenants: new Set(value.tenants), plans };
}

const loadPlan: LoadPlan = async tenantId => {
  const response = await callInternalService<{ success: boolean; data: { plan: unknown } }>({
    service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
    tenantId, method: 'GET', path: '/api/v1/internal/usage', timeoutMs: 3000,
  });
  if (!response.success || !response.data) throw new Error('Missing usage response');
  const row = response.data.plan;
  if (row === null) return null;
  if (!object(row) || !validLabel(row.plan) || typeof row.enabled !== 'boolean') throw new Error('Invalid platform plan');
  return { plan: row.plan, enabled: row.enabled };
};

export function commercialGuard(policy: Policy | null, resolve: LoadPlan = loadPlan) {
  // Only coalesce simultaneous requests. Auth owns invalidation on plan changes.
  const pending = new Map<string, ReturnType<LoadPlan>>();
  return async (tenantId: string, service: string, route = '') => {
    if (!policy || !commercialServices.some(value => value === service)) return;
    if (!validLabel(tenantId)) throw new NexusError('UNAUTHORIZED', 'Workspace identity required', 401);
    if (!policy.tenants.has('*') && !policy.tenants.has(tenantId)) return;
    let current;
    try {
      const active = pending.get(tenantId) ?? resolve(tenantId).finally(() => pending.delete(tenantId));
      pending.set(tenantId, active);
      current = await active;
    } catch {
      throw new NexusError('ENTITLEMENT_UNAVAILABLE', 'Workspace plan could not be verified. Please retry.', 503);
    }
    const grants = current?.enabled ? policy.plans.get(current.plan) : undefined;
    // The CRM scoring API also exposes model administration and predictions.
    const prediction = service === 'crm-service' && /^\/api\/v1\/ai(?:\/|$)/.test(route);
    if (!grants?.has(service as Service) || (prediction && !grants.has('chatbot-service'))) {
      throw new NexusError('FEATURE_NOT_ENTITLED', 'This feature is unavailable on your workspace plan. Contact your administrator.', 403);
    }
  };
}

export const checkCommercialAccess = commercialGuard(parseCommercialPolicy(process.env.NEXUS_COMMERCIAL_POLICY_JSON));
