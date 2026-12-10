import type { NexusProducer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import type { PortalPrisma } from '../prisma.js';
import { emitPortalEngagement } from './portal-events.js';
import { findPortalTokenByToken, type PinnedPortalToken } from '../lib/pinned-lookup.js';

type EntityType = 'QUOTE' | 'CONTRACT' | 'INVOICE' | 'ACCOUNT';

/**
 * Terminal decisions a portal recipient can make on a shared entity. Once an
 * entity has been accepted or rejected, the opposite (or a repeat) decision is
 * an illegal transition and must be rejected — this is derived from the
 * existing `PortalAuditLog` history so no schema change is required.
 */
type PortalDecision = 'accepted' | 'rejected';

export class IllegalPortalTransitionError extends Error {
  constructor(
    public readonly from: PortalDecision,
    public readonly to: PortalDecision
  ) {
    super(`Portal entity already ${from}; cannot ${to}.`);
    this.name = 'IllegalPortalTransitionError';
  }
}

function serviceFor(entityType: EntityType): string {
  if (entityType === 'ACCOUNT') return process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
  return process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3003';
}

/**
 * Request context captured from the portal HTTP request so the audit trail can
 * record who opened / acted on a shared link. Both fields are optional.
 */
export interface PortalRequestContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Flips a shared quote SENT → VIEWED in finance-service (the authority for quote
 * status) when its portal link is opened. Uses the finance internal endpoint
 * guarded by `x-service-token`. NOT fire-and-forget: failures are surfaced as a
 * clear warning (with status/body) rather than silently swallowed, so a failed
 * flip is diagnosable. Never throws — a finance outage must not break the portal
 * read path — but it always logs.
 */
async function markQuoteViewedInFinance(
  tenantId: string,
  quoteId: string,
  token: string
): Promise<void> {
  const base = process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3003';
  const serviceToken = process.env.INTERNAL_SERVICE_TOKEN ?? '';
  try {
    const res = await fetch(`${base}/api/v1/internal/quotes/${quoteId}/mark-viewed`, {
      method: 'POST',
      headers: {
        'x-service-token': serviceToken,
        'x-tenant-id': tenantId,
        'x-correlation-id': token,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      // eslint-disable-next-line no-console
      console.warn(
        `[portal-service] mark-viewed failed for quote ${quoteId}: HTTP ${res.status} ${body}`
      );
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[portal-service] mark-viewed request errored for quote ${quoteId}:`, err);
  }
}

/**
 * Forwards a portal accept/reject decision to finance-service (the quote
 * authority). Returns `true` only when finance confirms the status flip.
 * Never throws (a finance outage must not roll back the recorded portal
 * decision), but ALWAYS logs a clear warning on failure so a swallowed flip is
 * diagnosable — the caller returns `statusFlipped` to the route so the portal
 * response reflects reality instead of a false success.
 */
async function forwardDecisionToFinance(
  entityType: EntityType,
  entityId: string,
  decision: 'accept' | 'reject',
  tenantId: string,
  token: string,
  reason?: string
): Promise<boolean> {
  const base = serviceFor(entityType);
  const serviceToken = process.env.INTERNAL_SERVICE_TOKEN ?? '';
  try {
    // The internal decision route, not the user one. The user route authorises a
    // person by JWT and permission; a mesh token there is a 401, which is what
    // every portal rejection used to be. Same shape as accept, which already had
    // an internal counterpart.
    const res = await fetch(`${base}/api/v1/internal/quotes/${entityId}/${decision}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceToken}`,
        'x-service-token': serviceToken,
        'x-tenant-id': tenantId,
        'x-correlation-id': token,
        'Content-Type': 'application/json',
      },
      body: decision === 'reject' ? JSON.stringify({ reason }) : undefined,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      // eslint-disable-next-line no-console
      console.warn(
        `[portal-service] finance ${decision} failed for quote ${entityId}: HTTP ${res.status} ${body} — quote status NOT flipped`
      );
      return false;
    }
    return true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[portal-service] finance ${decision} request errored for quote ${entityId} — quote status NOT flipped:`,
      err
    );
    return false;
  }
}


/**
 * Where the portal reads the entity a token names.
 *
 * These are the internal, tenant-from-header read routes - one record each, id and
 * tenant in the same predicate on the serving side. The portal has no user session, so
 * the user-JWT routes were a 401 for every customer; the old code turned that 401 into
 * `data: null` and the page rendered blank with nothing logged, which is worse than an
 * error because it looks like an empty record.
 *
 * QUOTE, INVOICE and CONTRACT are finance's internal revenue surface; ACCOUNT is crm's
 * internal account route. There is deliberately no list route here.
 */
function entityReadRoute(entityType: EntityType, entityId: string): string {
  const finance = process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3003';
  const crm = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
  const id = encodeURIComponent(entityId);
  switch (entityType) {
    case 'QUOTE':
      return `${finance}/api/v1/internal/revenue/quotes/${id}`;
    case 'INVOICE':
      return `${finance}/api/v1/internal/revenue/invoices/${id}`;
    case 'CONTRACT':
      return `${finance}/api/v1/internal/revenue/contracts/${id}`;
    case 'ACCOUNT':
      return `${crm}/api/v1/internal/accounts/${id}`;
    default:
      throw new Error(`Portal has no read route for entity type ${String(entityType)}`);
  }
}

/**
 * Read the entity a portal token names, or explain why not.
 *
 * A 404 means the record is gone: the caller gets null and the route answers the same
 * "expired or invalid" it answers for a dead token, which is the truth from the
 * customer's side. Anything else is an outage and throws, so the customer gets a 502
 * instead of a blank page.
 */
async function readPortalEntity(
  entityType: EntityType,
  entityId: string,
  tenantId: string
): Promise<unknown> {
  const res = await fetch(entityReadRoute(entityType, entityId), {
    headers: {
      'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
      'x-tenant-id': tenantId,
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Portal entity read failed for ${entityType} ${entityId} (status ${res.status})`);
  }
  const body = (await res.json()) as { data?: unknown };
  return body.data ?? null;
}

/**
 * Portal service.
 *
 * THE TENANT BOUNDARY ON THE PUBLIC ROUTES
 * `/portal/:token*` carries no JWT, so there is no tenant in the request. Every
 * public method here therefore follows the same two steps:
 *
 *   1. `findPortalTokenByToken` — one transaction, one transaction-local setting,
 *      one row: the token names it and the pin policy admits it. Read-only.
 *   2. `runInTenantScope({ tenantId: row.tenantId }, ...)` — everything else, on
 *      the tenant-scoped client, so tenant_isolation is the policy in force.
 *
 * Before this, step 1 ran on the raw client expecting the token to be enough.
 * It is not: RLS applies to the app role whatever client you hold, so the lookup
 * returned zero rows and every customer got a 404 on a live link.
 */
export function createPortalService(
  prisma: PortalPrisma,
  pinPrisma: PortalPrisma,
  producer?: NexusProducer | null
) {
  const service = {
    async createToken(
      tenantId: string,
      entityType: EntityType,
      entityId: string,
      createdBy: string,
      expiresInDays: number
    ) {
      const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
      return prisma.portalToken.create({
        data: { tenantId, entityType, entityId, createdBy, expiresAt },
      });
    },

    async listTokens(tenantId: string, entityId?: string) {
      return prisma.portalToken.findMany({
        where: { tenantId, entityId },
        orderBy: { createdAt: 'desc' },
      });
    },

    async deleteToken(tenantId: string, id: string) {
      return prisma.portalToken.deleteMany({ where: { tenantId, id } });
    },

    async getPortalContext(token: string, reqCtx: PortalRequestContext = {}) {
      const row = await findPortalTokenByToken(pinPrisma, token);
      if (!row || row.expiresAt < new Date()) return null;
      return runInTenantScope({ tenantId: row.tenantId }, async () => {
        await prisma.portalToken.update({
          where: { id: row.id },
          data: { viewCount: { increment: 1 } },
        });
        // Persist the view to the portal audit trail, populating ipAddress /
        // userAgent (columns that existed but were never written). Fail-open.
        await service.recordAction(row, 'viewed', reqCtx).catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('[portal-service] failed to record portal view audit log:', err);
        });
        // For shared quotes, flip the quote SENT → VIEWED in finance (authority).
        if (row.entityType === 'QUOTE') {
          await markQuoteViewedInFinance(row.tenantId, row.entityId, row.token);
        }
        const entityData = await readPortalEntity(row.entityType, row.entityId, row.tenantId);
        // The token is live but the record it names is gone: there is nothing to show, and
        // the route's "expired or invalid" answer is the truth from the customer's side.
        if (entityData === null) return null;
        const branding =
          (await prisma.portalBranding.findUnique({ where: { tenantId: row.tenantId } })) ??
          ({ logoUrl: null, primaryColor: '#3B82F6', companyName: 'Nexus' } as const);
        // Surface the view to the internal CRM timeline (fire-and-forget).
        await emitPortalEngagement(producer, {
          tenantId: row.tenantId,
          entityType: row.entityType,
          entityId: row.entityId,
          action: 'viewed',
          token: row.token,
        });
        return {
          token: row.token,
          tenantId: row.tenantId,
          entityType: row.entityType,
          entityId: row.entityId,
          entityData,
          branding,
        };
      });
    },

    /**
     * Record one portal action against the token's row.
     *
     * Takes the pinned row rather than a bare token: the audit row has to carry
     * the tenant that owns the token, and the old signature defaulted to the
     * literal string 'unknown' when it could not resolve one — a value the
     * tenant_isolation WITH CHECK rejects outright. Must be called inside the
     * tenant scope of `row.tenantId`.
     */
    async recordAction(
      row: PinnedPortalToken,
      action: 'viewed' | 'accepted' | 'rejected' | 'downloaded',
      reqCtx: PortalRequestContext = {}
    ) {
      const log = await (prisma as any).portalAuditLog.create({
        data: {
          tenantId: row.tenantId,
          token: row.token,
          entityType: row.entityType,
          entityId: row.entityId,
          action,
          // Populate the ipAddress/userAgent audit columns (previously unused).
          ipAddress: reqCtx.ipAddress ?? null,
          userAgent: reqCtx.userAgent ?? null,
        },
      });
      // The 'downloaded' action is recorded directly from the download route
      // (accept/reject/viewed emit at their own call sites), so surface it to
      // the internal timeline here to avoid missing that engagement signal.
      if (action === 'downloaded') {
        await emitPortalEngagement(producer, {
          tenantId: row.tenantId,
          entityType: row.entityType,
          entityId: row.entityId,
          action: 'downloaded',
          token: row.token,
        });
      }
      return log;
    },

    /** Record a download against the token that named it. */
    async recordDownload(token: string, reqCtx: PortalRequestContext = {}) {
      const row = await findPortalTokenByToken(pinPrisma, token);
      if (!row) return null;
      return runInTenantScope({ tenantId: row.tenantId }, () =>
        service.recordAction(row, 'downloaded', reqCtx)
      );
    },

    /**
     * Determine whether a token's entity already has a terminal decision by
     * inspecting the existing audit-log history. Fail-open: if the lookup
     * throws, we return null (no known decision) so we never block the action.
     * Callers run this inside the token's tenant scope, where the audit rows are
     * visible.
     */
    async priorDecision(token: string): Promise<PortalDecision | null> {
      try {
        const last = await (prisma as any).portalAuditLog.findFirst({
          where: { token, action: { in: ['accepted', 'rejected'] } },
          orderBy: { createdAt: 'desc' },
        });
        return (last?.action as PortalDecision | undefined) ?? null;
      } catch {
        return null;
      }
    },

    async accept(token: string, reqCtx: PortalRequestContext = {}) {
      const row = await findPortalTokenByToken(pinPrisma, token);
      if (!row) return null;
      return runInTenantScope({ tenantId: row.tenantId }, async () => {
        const prior = await service.priorDecision(token);
        // Guarded transition: only allow accept from a fresh (no-decision) state.
        if (prior && prior !== 'accepted') throw new IllegalPortalTransitionError(prior, 'accepted');
        await service.recordAction(row, 'accepted', reqCtx);
        await emitPortalEngagement(producer, {
          tenantId: row.tenantId,
          entityType: row.entityType,
          entityId: row.entityId,
          action: 'accepted',
          token: row.token,
        });
        // Flip the quote status in finance (authority). Surface failures: do NOT
        // report success to the portal while the status flip silently failed.
        const statusFlipped = await forwardDecisionToFinance(row.entityType, row.entityId, 'accept', row.tenantId, row.token);
        return { accepted: true, statusFlipped };
      });
    },

    async reject(token: string, reason?: string, reqCtx: PortalRequestContext = {}) {
      const row = await findPortalTokenByToken(pinPrisma, token);
      if (!row) return null;
      return runInTenantScope({ tenantId: row.tenantId }, async () => {
        const prior = await service.priorDecision(token);
        // Guarded transition: only allow reject from a fresh (no-decision) state.
        if (prior && prior !== 'rejected') throw new IllegalPortalTransitionError(prior, 'rejected');
        await service.recordAction(row, 'rejected', reqCtx);
        await emitPortalEngagement(producer, {
          tenantId: row.tenantId,
          entityType: row.entityType,
          entityId: row.entityId,
          action: 'rejected',
          token: row.token,
          reason,
        });
        const statusFlipped = await forwardDecisionToFinance(row.entityType, row.entityId, 'reject', row.tenantId, row.token, reason);
        return { rejected: true, statusFlipped };
      });
    },

    async getBranding(tenantId: string) {
      return prisma.portalBranding.findUnique({ where: { tenantId } });
    },

    async updateBranding(
      tenantId: string,
      input: { logoUrl?: string | null; primaryColor?: string; companyName?: string | null }
    ) {
      return prisma.portalBranding.upsert({
        where: { tenantId },
        update: input,
        create: { tenantId, ...input },
      });
    },
  };

  return service;
}
