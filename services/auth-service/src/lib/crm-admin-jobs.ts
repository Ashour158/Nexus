import { z } from 'zod';
import { callInternalService } from '@nexus/service-utils';
import { encryptField, decryptField } from '@nexus/security';
import type { JwtPayload } from '@nexus/shared-types';
import type { AuthPrisma } from '../prisma.js';

const modules = ['accounts', 'activities', 'contacts', 'deals', 'leads'] as const;
const id = z.string().trim().min(1).max(160);
export const transferRequest = z.object({
  fromUserId: id, toUserId: id,
  modules: z.array(z.enum(['all', ...modules])).min(1).default(['all']),
}).refine(row => row.fromUserId !== row.toUserId).transform(row => ({
  ...row, kind: 'TRANSFER' as const,
  modules: row.modules.includes('all') ? [...modules] : [...new Set(row.modules)],
}));
export const exportRequest = z.object({
  subjectId: id.optional(), subjectEmail: z.string().trim().email().optional(),
}).refine(row => Boolean(row.subjectEmail || row.subjectId)).transform(row => ({ ...row, kind: 'EXPORT' as const }));
type Input = z.infer<typeof transferRequest> | z.infer<typeof exportRequest>;
const publicFields = {
  id: true, requestedBy: true, kind: true, status: true, summary: true, counts: true,
  attempts: true, createdAt: true, completedAt: true, expiresAt: true,
} as const;
export function isAdmin(jwt: JwtPayload) {
  return Boolean(jwt?.sub && jwt.tenantId && jwt.roles?.some(role => ['admin', 'super_admin', 'superadmin'].includes(role.toLowerCase())));
}

function key() {
  const value = process.env.ENCRYPTION_MASTER_KEY;
  if (!value || value.length < 32) throw new Error('Encryption unavailable');
  return value;
}
function seal(tenantId: string, value: unknown) {
  return JSON.stringify(encryptField('crmJob', JSON.stringify({ tenantId, value }), key()));
}
function open(tenantId: string, ciphertext: string) {
  const payload = JSON.parse(decryptField('crmJob', JSON.parse(ciphertext), key()));
  if (payload.tenantId !== tenantId) throw new Error('Invalid tenant');
  return payload.value;
}

export function adminJobs(prisma: AuthPrisma) {
  async function execute(jwt: JwtPayload, job: { id: string; input: string | null; requestedBy: string; attempts: number }) {
    const { tenantId } = jwt;
    const where = { tenantId, id: job.id, status: 'RUNNING', attempts: job.attempts };
    let failure = 'Check encryption key configuration and retry';
    try {
      const input = open(tenantId, job.input!) as Input;
      if (input.kind === 'TRANSFER') {
        failure = 'Check source and active destination in this workspace';
        const [from, to] = await Promise.all([
          prisma.user.findFirst({ where: { tenantId, id: input.fromUserId }, select: { id: true } }),
          prisma.user.findFirst({ where: { tenantId, id: input.toUserId, isActive: true }, select: { id: true } }),
        ]);
        if (!from || !to) throw new Error('Invalid transfer subjects');
      }
      failure = 'CRM did not confirm completion. Check availability and retry this job';
      const response = await callInternalService<{ success: boolean; data?: { counts: Record<string, number>; snapshot?: unknown } }>({
        service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
        path: '/api/v1/internal/governance/job', method: 'POST', tenantId, timeoutMs: 45000,
        body: { tenantId, requestedBy: job.requestedBy, jobId: job.id, input },
      });
      const counts = response.data?.counts;
      const expected = input.kind === 'EXPORT' ? ['contacts','leads'] : input.modules;
      if (!response.success || !counts || expected.some(name => !Number.isSafeInteger(counts[name]) || counts[name] < 0)
        || (input.kind === 'EXPORT' && !response.data?.snapshot)) throw new Error('Incomplete receipt');
      const summary = expected.map(name => name + ' ' + counts[name]).join(' · ');
      failure = 'Unable to save receipt. Retry to reconcile the original transaction';
      return await prisma.crmAdminJob.update({
        where,
        data: {
          status: 'COMPLETED', counts, completedAt: new Date(), input: null,
          summary: input.kind === 'EXPORT' ? 'CRM profiles · ' + summary : 'Reassigned · ' + summary,
          ...(input.kind === 'EXPORT' && {
            result: seal(tenantId, response.data?.snapshot), expiresAt: new Date(Date.now() + 86400000),
          }),
        }, select: publicFields,
      });
    } catch {
      return prisma.crmAdminJob.update({ where, data: { status: 'FAILED', summary: failure }, select: publicFields });
    }
  }
  return {
    async start(jwt: JwtPayload, input: Input) {
      if (!isAdmin(jwt)) throw new Error('Administrator required');
      const { tenantId, sub } = jwt;
      const job = await prisma.$transaction(async tx => {
        const created = await tx.crmAdminJob.create({ data: {
          tenantId, requestedBy: sub, input: seal(tenantId, input), kind: input.kind,
          summary: input.kind === 'TRANSFER' ? 'Reassigning ' + input.modules.join(', ') : 'Preparing CRM profile export',
        } });
        await tx.auditLog.create({ data: {
          tenantId, userId: sub, action: 'CRM_' + input.kind, resource: 'CrmAdminJob', resourceId: created.id,
          newValue: input.kind === 'TRANSFER' ? input : { scope: 'CRM profiles only' },
        } });
        return created;
      });
      return execute(jwt, job);
    },

    async list(tenantId: string) {
      await prisma.crmAdminJob.updateMany({
        where: { tenantId, status: 'RUNNING', updatedAt: { lt: new Date(Date.now() - 120000) } },
        data: { status: 'FAILED', summary: 'Interrupted before confirmation. Retry to reconcile.' },
      });
      await prisma.crmAdminJob.updateMany({
        where: { tenantId, result: { not: null }, expiresAt: { lte: new Date() } },
        data: { result: null, status: 'EXPIRED' },
      });
      return prisma.crmAdminJob.findMany({ where: { tenantId }, select: publicFields, orderBy: { createdAt: 'desc' }, take: 200 });
    },

    async retry(jwt: JwtPayload, id: string) {
      if (!isAdmin(jwt)) throw new Error('Administrator required');
      const { tenantId, sub } = jwt;
      const job = await prisma.$transaction(async tx => {
        const claim = await tx.crmAdminJob.updateMany({
          where: { tenantId, id, status: 'FAILED' },
          data: { status: 'RUNNING', summary: 'Reconciling', attempts: { increment: 1 } },
        });
        if (claim.count !== 1) return null;
        await tx.auditLog.create({ data: { tenantId, userId: sub, action: 'CRM_RETRY', resource: 'CrmAdminJob', resourceId: id } });
        return tx.crmAdminJob.findFirst({ where: { tenantId, id } });
      });
      return job ? execute(jwt, job) : null;
    },

    async download(jwt: JwtPayload, id: string) {
      if (!isAdmin(jwt)) return null;
      const { tenantId, sub } = jwt;
      const row = await prisma.crmAdminJob.findFirst({
        where: { tenantId, id, kind: 'EXPORT', status: 'COMPLETED', expiresAt: { gt: new Date() } },
      });
      if (!row?.result) return null;
      const result = open(tenantId, row.result);
      await prisma.auditLog.create({ data: { tenantId, userId: sub, action: 'CRM_DOWNLOAD', resource: 'CrmAdminJob', resourceId: id } });
      return result;
    },
  };
}
