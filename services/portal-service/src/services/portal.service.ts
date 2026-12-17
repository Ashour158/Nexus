import type { NexusProducer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import type { PortalPrisma } from '../prisma.js';
import { emitPortalEngagement } from './portal-events.js';
import { findPortalTokenByToken, type PinnedPortalToken } from '../lib/pinned-lookup.js';

type EntityType = 'QUOTE' | 'CONTRACT' | 'INVOICE' | 'ACCOUNT';

// A repeated decision retries the same Finance transition. An opposite decision is never a retry.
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
  return process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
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
  const base = process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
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

interface QuoteSnapshot {
  id: string;
  status: string;
  currency: string;
  version: number;
  total: number;
  subtotal: number;
  expiresAt?: string;
  validUntil?: string;
  lineItems: unknown[];
}

export class PortalQuoteChangedError extends Error {}

function serviceHeaders(tenantId: string) {
  return { 'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '', 'x-tenant-id': tenantId };
}

async function readQuote(tenantId: string, id: string): Promise<QuoteSnapshot | null> {
  const url = serviceFor('QUOTE') + '/api/v1/internal/quotes/' + encodeURIComponent(id);
  try {
    const response = await fetch(url, { headers: serviceHeaders(tenantId), signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const { data } = await response.json() as { data?: QuoteSnapshot };
    if (!data || data.id !== id || !Number.isFinite(data.total) || !Number.isFinite(data.subtotal) ||
        !/^[A-Z]{3}$/.test(data.currency) || !Number.isInteger(data.version) ||
        !Array.isArray(data.lineItems) || !data.lineItems.length) return null;
    return data;
  } catch {
    return null;
  }
}

function confirmed(status: string, action: PortalDecision) {
  return action === 'accepted' ? ['ACCEPTED', 'CONVERTED'].includes(status) : status === 'REJECTED';
}

async function forwardDecisionToFinance(
  tenantId: string, quote: QuoteSnapshot, action: PortalDecision, reason?: string
): Promise<boolean> {
  const url = serviceFor('QUOTE') + '/api/v1/internal/quotes/' + encodeURIComponent(quote.id) + '/decision';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...serviceHeaders(tenantId), 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: action === 'accepted' ? 'accept' : 'reject', version: quote.version, reason }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 409) throw new PortalQuoteChangedError();
    if (!res.ok) return false;
    const result = await res.json() as { success?: boolean; data?: { status?: string } };
    return result.success === true && confirmed(result.data?.status ?? '', action);
  } catch (err) {
    if (err instanceof PortalQuoteChangedError) throw err;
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
 * QUOTE uses the customer-safe projection. INVOICE and CONTRACT use revenue; ACCOUNT is crm's
 * internal account route. There is deliberately no list route here.
 */
function entityReadRoute(entityType: EntityType, entityId: string): string {
  const finance = process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
  const crm = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
  const id = encodeURIComponent(entityId);
  switch (entityType) {
    case 'QUOTE':
      return `${finance}/api/v1/internal/quotes/${id}`;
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
  if (entityType !== 'QUOTE' || !body.data) return body.data ?? null;
  // An unauthenticated link must not expose the internal notes or customer
  // identifiers that are also present on the account-portal projection.
  const quote = body.data as Record<string, unknown>;
  const lineItems = Array.isArray(quote.lineItems) ? quote.lineItems.map(line => {
    if (!line || typeof line !== 'object') return null;
    return Object.fromEntries([
      'name', 'productName', 'description', 'quantity', 'listPrice', 'unitPrice', 'discountPercent', 'discountAmount', 'total',
    ].map(key => [key, line[key]]));
  }) : [];
  return { lineItems, ...Object.fromEntries([
    'id', 'quoteNumber', 'name', 'status', 'version', 'validUntil', 'expiresAt',
    'currency', 'subtotal', 'discountAmount', 'taxAmount', 'total', 'terms', 'paymentTerms',
  ].map(key => [key, quote[key]])) };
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
        if (row.entityType === 'QUOTE' && !['SENT', 'VIEWED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CONVERTED']
          .includes((entityData as QuoteSnapshot).status)) return null;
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
          decision: row.entityType === 'QUOTE' ? await service.priorDecision(token) : null,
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

    async priorDecision(token: string): Promise<PortalDecision | null> {
      const last = await prisma.portalAuditLog.findFirst({
        where: { token, action: { in: ['accepted', 'rejected', 'pending_accepted', 'pending_rejected'] } },
        orderBy: { createdAt: 'desc' },
      });
      return last ? last.action.endsWith('accepted') ? 'accepted' : 'rejected' : null;
    },

    async decide(token: string, action: PortalDecision, reqCtx: PortalRequestContext, reason?: string, version?: number) {
      const row = await findPortalTokenByToken(pinPrisma, token);
      if (!row || row.expiresAt <= new Date() || row.entityType !== 'QUOTE') return null;
      return runInTenantScope({ tenantId: row.tenantId }, async () => {
        const quote = await readQuote(row.tenantId, row.entityId);
        if (!quote) throw new PortalQuoteChangedError();
        const done = confirmed(quote.status, action);
        if (!done && (!['SENT', 'VIEWED'].includes(quote.status) ||
            (version !== undefined && version !== quote.version) ||
            [quote.expiresAt, quote.validUntil].some(d => d && !(Date.parse(d) > Date.now())))) {
          throw new PortalQuoteChangedError();
        }
        const reserve = async (final: boolean) => prisma.$transaction(async tx => {
          // Serialize decisions for one token without holding a lock over a network request.
          const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "PortalToken"
            WHERE id = ${row.id} AND "expiresAt" > NOW() FOR UPDATE`;
          if (!locked.length) throw new PortalQuoteChangedError();
          const prior = await tx.portalAuditLog.findFirst({
            where: { token, action: { in: ['accepted', 'rejected', 'pending_accepted', 'pending_rejected'] } },
            orderBy: { createdAt: 'desc' },
          });
          if (prior) {
            const previous = prior.action.endsWith('accepted') ? 'accepted' : 'rejected';
            if (previous !== action) throw new IllegalPortalTransitionError(previous, action);
            if (!final || prior.action === action) return false;
          } else if (done) {
            return false;
          }
          await tx.portalAuditLog.create({
            data: { tenantId: row.tenantId, entityType: row.entityType, entityId: row.entityId, token,
              action: final ? action : 'pending_' + action,
              ipAddress: reqCtx.ipAddress ?? null, userAgent: reqCtx.userAgent ?? null },
          });
          return true;
        });
        await reserve(false);
        const statusFlipped = done || await forwardDecisionToFinance(row.tenantId, quote, action, reason);
        if (statusFlipped && await reserve(true)) {
          await emitPortalEngagement(producer, {
            tenantId: row.tenantId, entityType: row.entityType, entityId: row.entityId, action, token, reason,
          });
        }
        return statusFlipped;
      });
    },

    async accept(token: string, reqCtx: PortalRequestContext = {}, version?: number) {
      const statusFlipped = await service.decide(token, 'accepted', reqCtx, undefined, version);
      return statusFlipped === null ? null : { accepted: statusFlipped, statusFlipped };
    },

    async reject(token: string, reason?: string, reqCtx: PortalRequestContext = {}, version?: number) {
      const statusFlipped = await service.decide(token, 'rejected', reqCtx, reason, version);
      return statusFlipped === null ? null : { rejected: statusFlipped, statusFlipped };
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
