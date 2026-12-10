import type { FinancePrisma } from '../prisma.js';
import { callInternalService } from '@nexus/service-utils';

/** Approver tiers for the tiered discount matrix (feature 4). */
/** Where approval-service lives. One reader, so a base URL typo cannot differ per call. */
function approvalServiceBase(): string {
  return (process.env.APPROVAL_SERVICE_URL ?? 'http://localhost:3014').replace(/\/$/, '');
}

export type DiscountApproverTier = 'AUTO' | 'MANAGER' | 'DIRECTOR' | 'VP' | 'CFO';

export type DiscountApprovalResult = {
  required: boolean;
  requestId?: string;
  thresholdPercent: number;
  actualDiscountPercent: number;
  /** Tier/level required to approve this discount band. */
  approverTier: DiscountApproverTier;
  /**
   * Set when approval-service could not be reached or refused the call. The
   * discount is still blocked (`required: true`), but the caller can say why
   * instead of handing the rep a request id that names nothing.
   */
  blockedReason?: string;
  /** True when the tenant has no approval policy to route this discount to. */
  noPolicyConfigured?: boolean;
};

/**
 * Tiered discount approver matrix. Each band names the *maximum* discount % it
 * covers and the approver tier that must sign off. The first (auto) band never
 * requires approval. Bands are configurable via env (see `resolveMatrix`).
 */
type DiscountBand = { maxPercent: number; tier: DiscountApproverTier };

const DEFAULT_MATRIX: DiscountBand[] = [
  { maxPercent: 15, tier: 'AUTO' },
  { maxPercent: 30, tier: 'MANAGER' },
  { maxPercent: 40, tier: 'DIRECTOR' },
  { maxPercent: Number.POSITIVE_INFINITY, tier: 'VP' },
];

/**
 * Reason codes that escalate the approver tier by one level. Strategic/executive
 * exceptions and competitive matches carry more risk and are bumped up.
 */
const ESCALATING_REASON_CODES = new Set([
  'EXECUTIVE_EXCEPTION',
  'STRATEGIC_ACCOUNT',
]);

const TIER_ORDER: DiscountApproverTier[] = ['AUTO', 'MANAGER', 'DIRECTOR', 'VP', 'CFO'];

/**
 * Resolves the band matrix. Thresholds are overridable via env so ops can tune
 * without a deploy; falls back to the default bands (and to the legacy
 * `DISCOUNT_APPROVAL_THRESHOLD` for the auto ceiling when the new vars are
 * absent so existing behaviour is preserved).
 */
function resolveMatrix(): DiscountBand[] {
  const num = (value: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  const autoMax =
    num(process.env.DISCOUNT_TIER_AUTO_MAX) ??
    num(process.env.DISCOUNT_APPROVAL_THRESHOLD) ??
    15;
  const managerMax = num(process.env.DISCOUNT_TIER_MANAGER_MAX) ?? 30;
  const directorMax = num(process.env.DISCOUNT_TIER_DIRECTOR_MAX) ?? 40;
  return [
    { maxPercent: autoMax, tier: 'AUTO' },
    { maxPercent: managerMax, tier: 'MANAGER' },
    { maxPercent: directorMax, tier: 'DIRECTOR' },
    { maxPercent: Number.POSITIVE_INFINITY, tier: 'VP' },
  ];
}

/** Selects the band whose ceiling first covers `discountPercent`. */
function selectBand(discountPercent: number, matrix: DiscountBand[]): DiscountBand {
  for (const band of matrix) {
    if (discountPercent <= band.maxPercent) return band;
  }
  return matrix[matrix.length - 1] ?? DEFAULT_MATRIX[DEFAULT_MATRIX.length - 1];
}

/** Escalates a tier by one level (capped at CFO) for high-risk reason codes. */
function escalateTier(tier: DiscountApproverTier): DiscountApproverTier {
  const idx = TIER_ORDER.indexOf(tier);
  const next = Math.min(idx + 1, TIER_ORDER.length - 1);
  return TIER_ORDER[next];
}

/**
 * Resolves the approver tier for a discount band, factoring in the reason code.
 * Exposed for callers that only need the routing decision (no approval I/O).
 */
export function resolveDiscountTier(
  actualDiscountPercent: number,
  reasonCode?: string
): { tier: DiscountApproverTier; thresholdPercent: number; required: boolean } {
  const matrix = resolveMatrix();
  const band = selectBand(actualDiscountPercent, matrix);
  let tier = band.tier;
  if (tier !== 'AUTO' && reasonCode && ESCALATING_REASON_CODES.has(reasonCode)) {
    tier = escalateTier(tier);
  }
  return {
    tier,
    thresholdPercent: matrix[0]?.maxPercent ?? 15,
    required: tier !== 'AUTO',
  };
}

async function fetchApprovalRows(
  tenantId: string,
  quoteId: string
): Promise<Array<{ id: string; status: string }>> {
  // Internal route + mesh credential. The end-user route this used to call
  // requires a JWT, so the mesh secret was 401'd and the 401 was turned into an
  // empty list - which read as "no approvals" and then as "no approval exists".
  const body = await callInternalService<{ data?: { data?: Array<{ id: string; status: string }> } }>({
    service: 'approval-service',
    baseUrl: approvalServiceBase(),
    path: '/api/v1/internal/approval/requests',
    tenantId,
    query: { module: 'quote', recordId: quoteId, limit: 100, page: 1 },
    timeoutMs: 5000,
  });
  return body?.data?.data ?? [];
}

async function postApprovalRequest(
  tenantId: string,
  quoteId: string,
  requesterId: string,
  quoteReference: string,
  actualDiscountPercent: number,
  discountAmount: number,
  subtotal: number,
  thresholdPercent: number,
  approverTier: DiscountApproverTier
): Promise<{ requestId?: string; noPolicy: boolean }> {
  try {
    const body = await callInternalService<{ data?: { id?: string } }>({
      service: 'approval-service',
      baseUrl: approvalServiceBase(),
      path: '/api/v1/internal/approval/requests',
      method: 'POST',
      tenantId,
      body: {
        module: 'quote',
        recordId: quoteId,
        requestedBy: requesterId,
        data: {
          quoteId,
          quoteReference,
          discountPercent: actualDiscountPercent,
          discountAmount,
          subtotal,
          thresholdPercent,
          approverTier,
          reason: 'DISCOUNT_THRESHOLD',
        },
      },
      timeoutMs: 5000,
    });
    const id = body?.data?.id;
    if (!id) {
      // A 2xx with no id is not an approval. Treat it as a failure so the caller
      // blocks with a reason instead of holding an id that names nothing.
      throw new Error('approval-service accepted the request but returned no request id');
    }
    return { requestId: id, noPolicy: false };
  } catch (err) {
    // 404 is the one answer that means "this tenant has no approval policy to
    // route to", which is a configuration fact rather than a failure. Every
    // other answer - 401, 403, 500, a timeout, a refused connection - is a
    // failure, and a failure may never be read as "no approval needed".
    if (statusOf(err) === 404) {
      return { noPolicy: true };
    }
    throw err;
  }
}

export async function checkDiscountApproval(
  _prisma: FinancePrisma,
  tenantId: string,
  quoteId: string,
  subtotal: number,
  discountAmount: number,
  requesterId: string,
  quoteReference: string,
  reasonCode?: string
): Promise<DiscountApprovalResult> {
  const actualDiscountPercent =
    subtotal > 0 ? (discountAmount / subtotal) * 100 : 0;

  // Tiered approver matrix (feature 4) replaces the single flat threshold.
  const { tier, thresholdPercent, required } = resolveDiscountTier(
    actualDiscountPercent,
    reasonCode
  );

  if (!required) {
    return {
      required: false,
      thresholdPercent,
      actualDiscountPercent,
      approverTier: tier,
    };
  }

  let rows: Array<{ id: string; status: string }>;
  try {
    rows = await fetchApprovalRows(tenantId, quoteId);
  } catch (err) {
    // A refusal is not "no approvals". The discount stays blocked, and the
    // reason says the check could not be completed rather than handing back a
    // request id that names nothing.
    return {
      required: true,
      thresholdPercent,
      actualDiscountPercent,
      approverTier: tier,
      blockedReason: `approval-service could not be reached: ${describe(err)}`,
    };
  }
  const pending = rows.find((r) => r.status === 'PENDING');
  if (pending) {
    return {
      required: true,
      requestId: pending.id,
      thresholdPercent,
      actualDiscountPercent,
      approverTier: tier,
    };
  }
  const approved = rows.find((r) => r.status === 'APPROVED');
  if (approved) {
    return {
      required: false,
      requestId: approved.id,
      thresholdPercent,
      actualDiscountPercent,
      approverTier: tier,
    };
  }

  let created: { requestId?: string; noPolicy: boolean };
  try {
    created = await postApprovalRequest(
      tenantId,
      quoteId,
      requesterId,
      quoteReference,
      actualDiscountPercent,
      discountAmount,
      subtotal,
      thresholdPercent,
      tier
    );
  } catch (err) {
    return {
      required: true,
      thresholdPercent,
      actualDiscountPercent,
      approverTier: tier,
      blockedReason: `the approval request could not be created: ${describe(err)}`,
    };
  }

  if (created.noPolicy) {
    // The tenant configured no approval policy to route this discount to. There
    // is no rule to enforce, so the discount proceeds - and says so out loud, so
    // "nobody set approvals up" is a recorded fact rather than an invisible
    // default.
    // eslint-disable-next-line no-console
    console.warn(
      JSON.stringify({
        level: 'warn',
        service: 'finance-service',
        component: 'discount-approval',
        message: 'no approval policy configured; discount proceeds without approval',
        tenantId,
        quoteId,
        discountPercent: Number(actualDiscountPercent.toFixed(2)),
        approverTier: tier,
      })
    );
    return {
      required: false,
      thresholdPercent,
      actualDiscountPercent,
      approverTier: tier,
      noPolicyConfigured: true,
    };
  }

  return {
    required: true,
    requestId: created.requestId,
    thresholdPercent,
    actualDiscountPercent,
    approverTier: tier,
  };
}

/** HTTP status carried by an InternalServiceError, without relying on class identity across module copies. */
function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function describe(err: unknown): string {
  const status = statusOf(err);
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  const prefix = [typeof code === 'string' ? code : undefined, status ? String(status) : undefined]
    .filter(Boolean)
    .join(' ');
  return prefix ? `${prefix}: ${message}` : message;
}
