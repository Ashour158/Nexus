import type { CrmPrisma } from '../prisma.js';
import { NexusError, NotFoundError } from '@nexus/service-utils';
import { governanceFailClosed, GovernanceUnavailableError } from './governance-mode.js';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import { recordRevision } from './record-revision.js';

type Submission = {
  tenantId: string;
  module: string;
  recordId: string;
  changes: Record<string, unknown>;
  submittedById: string;
  ifMatch?: string;
};

// Lock the exact tenant row through insertion. Even clients without If-Match
// get a server-observed revision so the reviewer cannot overwrite later edits.
export function submitForReview(prisma: CrmPrisma, input: Submission) {
  const { tenantId, module, recordId, changes, submittedById, ifMatch } = input;
  const table = module === 'account' ? Prisma.sql`"Account"`
    : module === 'contact' ? Prisma.sql`"Contact"`
    : module === 'deal' ? Prisma.sql`"Deal"` : null;
  if (!table) throw new NexusError('VALIDATION_ERROR', 'Unsupported review module.', 400);
  return prisma.$transaction(async tx => {
    const [record] = await tx.$queryRaw<{ updatedAt: Date }[]>`
      SELECT "updatedAt" FROM ${table}
      WHERE id = ${recordId} AND "tenantId" = ${tenantId} AND "deletedAt" IS NULL FOR SHARE
    `;
    if (!record) throw new NotFoundError(module, recordId);
    recordRevision(record.updatedAt, ifMatch);
    return tx.pendingChange.create({
      data: {
        tenantId, module, recordId, submittedById, baseRevision: record.updatedAt,
        changes: changes as Prisma.InputJsonValue, status: 'PENDING',
      },
    });
  });
}

/**
 * Respect the configured governance posture only while discovering whether
 * review is required. Once the policy matches, a failed submission (including
 * stale revisions and storage errors) must never fall through to a real edit.
 */
export async function interceptForReview(
  prisma: CrmPrisma, input: Submission
): Promise<{ pendingChangeId: string } | null> {
  const { tenantId, module, recordId, changes } = input;
  const keys = Object.keys(changes).filter(k => changes[k] !== undefined);
  if (!keys.length) return null;
  try {
    const config = await prisma.reviewProcessConfig.findFirst({
      where: { tenantId, module, isActive: true },
      select: { fields: true },
    });
    if (!config || !keys.some(k => config.fields.includes(k))) return null;
  } catch (err) {
    if (governanceFailClosed()) throw new GovernanceUnavailableError('review-process');
    // eslint-disable-next-line no-console
    console.warn(`[review-process] lookup failed for ${module}/${recordId}; allowing write (fail-open)`, err);
    return null;
  }
  const pending = await submitForReview(prisma, input);
  return { pendingChangeId: pending.id };
}
