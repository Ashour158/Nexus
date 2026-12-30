import type { JwtPayload } from '@nexus/shared-types';
import {
  checkPermission, createHttpClient, currentInternalServiceToken, ForbiddenError, NexusError, NotFoundError, PERMISSIONS, resolveRecordScope,
} from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

// Orders use the existing quote grants. Cap those grants at the seller's deal
// coverage, including for writes. Dedicated desk clients can have quote grants
// without a CRM role. Unscoped grants keep their existing tenant-wide meaning.
export async function commercialScope(jwt: Pick<JwtPayload, 'sub' | 'tenantId' | 'permissions'>, permission: string | string[]): Promise<{ owners?: string[]; hierarchyUnavailable?: true }> {
  const grants = jwt.permissions ?? [];
  const scopes = [PERMISSIONS.DEALS.READ, PERMISSIONS.QUOTES.READ, ...[permission].flat()]
    .map(key => resolveRecordScope(grants, key));
  if (scopes.includes('own')) return { owners: [jwt.sub] };
  if (!scopes.includes('team')) return {};

  const auth = createHttpClient({
    baseURL: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000', timeoutMs: 2500,
  });
  try {
    const result = await auth.get<{ success: boolean; data: { userId: string; tenantId: string }[] }>(
      `/api/v1/internal/users/${encodeURIComponent(jwt.sub)}/reports?recursive=true`,
      { 'x-service-token': currentInternalServiceToken(), 'x-tenant-id': jwt.tenantId },
    );
    if (result.success && Array.isArray(result.data)) {
      return { owners: [jwt.sub, ...result.data.filter(row => row.tenantId === jwt.tenantId &&
        typeof row.userId === 'string' && row.userId).map(row => row.userId)] };
    }
  } catch {
    // An unavailable organization chart must never widen access.
  }
  return { owners: [jwt.sub], hierarchyUnavailable: true };
}

export async function orderOwners(jwt: JwtPayload, permission: string | string[]) {
  return (await commercialScope(jwt, permission)).owners;
}

// Query the parent quote through the relation. Document, signature and
// discount IDs alone must not grant access to a peer's quote.
export async function guardQuoteChild(
  db: FinancePrisma, jwt: JwtPayload, id: string, permission: string,
  kind: 'document' | 'signature' | 'discount',
) {
  const owners = await orderOwners(jwt, permission);
  if (!owners) return;
  const tenantId = jwt.tenantId;
  const where = { tenantId, id, quote: { tenantId, ownerId: { in: owners } } };
  const select = { id: true };
  const found = kind === 'document'
    ? await db.quoteDocument.findFirst({ where, select })
    : kind === 'signature'
      ? await db.quoteESignEnvelope.findFirst({ where, select })
      : await db.discountRequest.findFirst({ where, select });
  if (!found) throw new NotFoundError(kind, id);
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
  kind: 'order' | 'fulfillment' | 'quote' | 'rfq' = 'order',
) {
  const { owners, hierarchyUnavailable } = await commercialScope(jwt, permission);
  if (!owners) return;
  const key = { tenantId: jwt.tenantId, id };
  const ownerId = { in: owners };
  const select = { id: true };
  if (kind === 'rfq') {
    if (!await db.rFQ.findFirst({ where: { ...key, ownerId, deletedAt: null }, select })) {
      // A directory outage must not look like a missing handoff, or disclose
      // whether a record exists outside the caller's scope.
      if (hierarchyUnavailable) throw new NexusError('UNAVAILABLE', 'Team membership could not be verified. Try again.', 503);
      throw new NotFoundError('RFQ', id);
    }
    return;
  }
  const found = kind === 'fulfillment'
    ? await db.orderFulfillment.findFirst({ where: { ...key, order: { tenantId: jwt.tenantId, ownerId } }, select })
    : kind === 'quote'
      ? await db.quote.findFirst({ where: { ...key, ownerId }, select })
      : await db.salesOrder.findFirst({ where: { ...key, ownerId }, select });
  if (!found) throw new NotFoundError(kind === 'order' ? 'SalesOrder' : kind === 'quote' ? 'Quote' : 'OrderFulfillment', id);
}
