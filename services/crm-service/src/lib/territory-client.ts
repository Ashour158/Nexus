import { callInternalService } from '@nexus/service-utils';

export function isTerritoryRoutingEnabled(): boolean {
  return Boolean(process.env.TERRITORY_SERVICE_URL?.trim());
}

export type TerritoryEntityType = 'lead' | 'deal';

export interface TerritoryAssignResult {
  territoryName?: string;
  territoryId?: string | null;
  ownerId?: string | null;
  ruleId?: string | null;
  viaAssignmentRule?: boolean;
  viaDefault?: boolean;
}

/**
 * Asks territory-service to route an entity from its routing `fields`. Returns
 * the assignment (whose fields may be null when nothing matched), or `null` when
 * the service is unconfigured/unreachable. NEVER throws.
 */
export async function assignTerritory(
  tenantId: string,
  entityType: TerritoryEntityType,
  fields: Record<string, unknown>
): Promise<TerritoryAssignResult | null> {
  const baseUrl = process.env.TERRITORY_SERVICE_URL?.trim();
  if (!baseUrl) return null;
  try {
    const res = await callInternalService<{ success: boolean; data?: TerritoryAssignResult }>({
      service: 'territory-service', baseUrl, tenantId, method: 'POST', timeoutMs: 4000,
      path: '/api/v1/internal/territories/assign',
      body: { tenantId, entityType, fields },
    });
    if (!res?.success || !res.data) return null;
    return res.data;
  } catch (err) {
    console.warn('[territory-client] assign failed; continuing without routing', err);
    return null;
  }
}
