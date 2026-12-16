import type { NexusProducer } from '@nexus/kafka';
import type { PortalPrisma } from '../prisma.js';
import { emitPortalEngagement } from './portal-events.js';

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

export function createPortalService(prisma: PortalPrisma, producer?: NexusProducer | null) {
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
      const row = await prisma.portalToken.findUnique({ where: { token } });
      if (!row || row.expiresAt < new Date()) return null;
      await prisma.portalToken.update({
        where: { id: row.id },
        data: { viewCount: { increment: 1 } },
      });
      // Persist the view to the portal audit trail, populating ipAddress /
      // userAgent (columns that existed but were never written). Fail-open.
      await service
        .recordAction(token, 'viewed', row.tenantId, row.entityType, row.entityId, reqCtx)
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('[portal-service] failed to record portal view audit log:', err);
        });
      // For shared quotes, flip the quote SENT → VIEWED in finance (authority).
      if (row.entityType === 'QUOTE') {
        await markQuoteViewedInFinance(row.tenantId, row.entityId, row.token);
      }
      const base = serviceFor(row.entityType);
      const path =
        row.entityType === 'QUOTE'
          ? `/api/v1/quotes/${row.entityId}`
          : row.entityType === 'INVOICE'
            ? `/api/v1/invoices/${row.entityId}`
            : row.entityType === 'ACCOUNT'
              ? `/api/v1/accounts/${row.entityId}`
              : `/api/v1/contracts/${row.entityId}`;
      const entityData = row.entityType === 'QUOTE' ? await readQuote(row.tenantId, row.entityId) : await fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${process.env.INTERNAL_SERVICE_TOKEN ?? ''}` },
      })
        .then((res) => (res.ok ? res.json() : { data: null }))
        .then((body: unknown) =>
          typeof body === 'object' && body !== null && 'data' in body
            ? (body as { data?: unknown }).data ?? null
            : null
        )
        .catch(() => null);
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
        entityType: row.entityType,
        entityId: row.entityId,
        entityData,
        decision: row.entityType === 'QUOTE' ? await service.priorDecision(token) : null,
        branding,
      };
    },

    async recordAction(token: string, action: 'viewed' | 'accepted' | 'rejected' | 'downloaded', tenantId?: string, entityType?: string, entityId?: string, reqCtx: PortalRequestContext = {}) {
      const row = await prisma.portalToken.findUnique({ where: { token } });
      const log = await (prisma as any).portalAuditLog.create({
        data: {
          tenantId: tenantId ?? row?.tenantId ?? 'unknown',
          token,
          entityType: entityType ?? row?.entityType ?? 'UNKNOWN',
          entityId: entityId ?? row?.entityId ?? 'unknown',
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
          tenantId: tenantId ?? row?.tenantId ?? 'unknown',
          entityType: entityType ?? row?.entityType ?? 'UNKNOWN',
          entityId: entityId ?? row?.entityId ?? 'unknown',
          action: 'downloaded',
          token,
        });
      }
      return log;
    },

    async priorDecision(token: string): Promise<PortalDecision | null> {
      const last = await prisma.portalAuditLog.findFirst({
        where: { token, action: { in: ['accepted', 'rejected', 'pending_accepted', 'pending_rejected'] } },
        orderBy: { createdAt: 'desc' },
      });
      return last ? last.action.endsWith('accepted') ? 'accepted' : 'rejected' : null;
    },

    async decide(token: string, action: PortalDecision, reqCtx: PortalRequestContext, reason?: string, version?: number) {
      const row = await prisma.portalToken.findUnique({ where: { token } });
      if (!row || row.expiresAt <= new Date() || row.entityType !== 'QUOTE') return null;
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
