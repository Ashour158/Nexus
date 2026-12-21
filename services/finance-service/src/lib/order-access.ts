import type { JwtPayload } from '@nexus/shared-types';
import {
  checkPermission, createHttpClient, ForbiddenError, NotFoundError, PERMISSIONS, resolveRecordScope,
} from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

// Orders use the existing quote grants. Cap those grants at the seller's deal
// coverage, including for writes. Dedicated desk clients can have quote grants
// without a CRM role. Unscoped grants keep their existing tenant-wide meaning.
export async function orderOwners(jwt: JwtPayload, permission: string | string[]): Promise<string[] | undefined> {
  const grants = jwt.permissions ?? [];
  const scopes = [PERMISSIONS.DEALS.READ, PERMISSIONS.QUOTES.READ, ...[permission].flat()]
    .map(key => resolveRecordScope(grants, key));
  if (scopes.includes('own')) return [jwt.sub];
  if (!scopes.includes('team')) return undefined;

  const token = process.env.INTERNAL_SERVICE_TOKEN;
  if (!token) return [jwt.sub];
  const auth = createHttpClient({
    baseURL: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000', timeoutMs: 2500,
  });
  try {
    const result = await auth.get<{ success: boolean; data: { userId: string; tenantId: string }[] }>(
      `/api/v1/internal/users/${encodeURIComponent(jwt.sub)}/reports?recursive=true`,
      { 'x-service-token': token, 'x-tenant-id': jwt.tenantId },
    );
    if (result.success && Array.isArray(result.data)) {
      return [jwt.sub, ...result.data.filter(row => row.tenantId === jwt.tenantId &&
        typeof row.userId === 'string' && row.userId).map(row => row.userId)];
    }
  } catch {
    // An unavailable organization chart must never widen access.
  }
  return [jwt.sub];
}

export function requireCancellationGrant(jwt: JwtPayload) {
  if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.QUOTES.APPROVE)) {
    throw new ForbiddenError(PERMISSIONS.QUOTES.APPROVE);
  }
}

// Check before returning related data or running a side effect. No owner changes
// are accepted by the order update endpoint. Avoid exposing out-of-scope IDs.
export async function guardOrderRecord(
  db: FinancePrisma, jwt: JwtPayload, id: string, permission: string | string[],
  kind: 'order' | 'fulfillment' | 'quote' = 'order',
) {
  const owners = await orderOwners(jwt, permission);
  if (!owners) return;
  const key = { tenantId: jwt.tenantId, id };
  const ownerId = { in: owners };
  const select = { id: true };
  const found = kind === 'fulfillment'
    ? await db.orderFulfillment.findFirst({ where: { ...key, order: { tenantId: jwt.tenantId, ownerId } }, select })
    : kind === 'quote'
      ? await db.quote.findFirst({ where: { ...key, ownerId }, select })
      : await db.salesOrder.findFirst({ where: { ...key, ownerId }, select });
  if (!found) throw new NotFoundError(kind === 'order' ? 'SalesOrder' : kind === 'quote' ? 'Quote' : 'OrderFulfillment', id);
}
