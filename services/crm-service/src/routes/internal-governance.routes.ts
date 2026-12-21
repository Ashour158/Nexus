import { activityVisibility } from '../lib/private-coaching.js';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { enterTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';
import { invalidateListCache } from '../lib/read-cache.js';
import { alsStore } from '../request-context.js';

const id = z.string().min(1).max(160);
const transfer = z.object({
  kind: z.literal('TRANSFER'), fromUserId: id, toUserId: id,
  modules: z.array(z.enum(['contacts', 'leads', 'activities', 'accounts', 'deals'])).min(1).max(5),
});
const job = z.object({
  tenantId: id, jobId: id, requestedBy: id,
  input: z.discriminatedUnion('kind', [transfer, z.object({
    kind: z.literal('EXPORT'), subjectEmail: z.string().email().optional(), subjectId: id.optional(),
  })]),
});
type Request = z.infer<typeof job>;

/** One transaction owns the whole selection and its receipt. A lost response
 * cannot cause the retry to transfer newly assigned records or report zero. */
export async function transferRecords(prisma: CrmPrisma, request: Request) {
  const { tenantId, jobId, requestedBy, input } = request;
  if (input.kind !== 'TRANSFER' || input.fromUserId === input.toUserId) throw new Error('Invalid owner selection');
  const key = createHash('sha256').update(JSON.stringify([tenantId, jobId])).digest('hex');
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const receipt = await tx.fieldChangeLog.findFirst({
      where: { tenantId, id: key, objectType: 'OwnershipTransfer', objectId: jobId },
    });
    if (receipt?.newValue) return JSON.parse(receipt.newValue) as Record<string, number>;
    const args = { where: { tenantId, ownerId: input.fromUserId }, data: { ownerId: input.toUserId } };
    const counts: Record<string, number> = {};
    for (const module of [...new Set(input.modules)].sort()) {
      const model = { contacts: tx.contact, leads: tx.lead, deals: tx.deal, activities: tx.activity, accounts: tx.account }[module];
      const change = module === 'activities'
        ? await tx.activity.updateMany({
            where: { tenantId, ownerId: input.fromUserId, ...activityVisibility() },
            data: { ownerId: input.toUserId },
          })
        : await (model as Pick<typeof tx.contact, 'updateMany'>).updateMany(args);
      counts[module] = change.count;
    }
    await tx.fieldChangeLog.create({ data: {
      tenantId, id: key, objectType: 'OwnershipTransfer', objectId: jobId, fieldName: 'ownerId',
      oldValue: JSON.stringify({ fromUserId: input.fromUserId, toUserId: input.toUserId }),
      newValue: JSON.stringify(counts), changedBy: requestedBy,
    } });
    return counts;
  }, { timeout: 30000 });
}

const profile = { id: true, firstName: true, lastName: true, email: true, phone: true } as const;
type Profile = { id: string; firstName: string; lastName: string; email: string | null; phone: string | null };

/** Ciphertext cannot be matched by SQL equality. Compare only decrypted CRM
 * profiles in bounded pages. Exclude notes and communications about others. */
async function exportProfiles(prisma: CrmPrisma, request: Request) {
  const { tenantId, input } = request;
  if (input.kind !== 'EXPORT' || (!input.subjectId && !input.subjectEmail)) throw new Error('Missing subject');
  const read = async (source: 'contact' | 'lead') => {
    const found: Profile[] = [];
    let last: string | undefined;
    for (;;) {
      const args = {
        where: { tenantId, id: input.subjectId ?? (last ? { gt: last } : undefined) },
        select: profile, orderBy: { id: 'asc' as const }, take: 250,
      };
      const rows: Profile[] = source === 'contact' ? await prisma.contact.findMany(args) : await prisma.lead.findMany(args);
      for (const row of rows) {
        if (!input.subjectEmail || row.email?.trim().toLowerCase() === input.subjectEmail.trim().toLowerCase()) found.push(row);
      }
      if (found.length > 500) throw new Error('Select one profile by ID');
      if (rows.length < 250 || input.subjectId) return found;
      last = rows[rows.length - 1].id;
    }
  };
  const contacts = await read('contact');
  const leads = await read('lead');
  return { counts: { contacts: contacts.length, leads: leads.length },
    snapshot: { scope: 'CRM contact and lead profiles only', generatedAt: new Date().toISOString(), contacts, leads } };
}

export async function registerGovernanceRoutes(app: FastifyInstance, prisma: CrmPrisma) {
  await app.register(async r => {
    r.post('/internal/governance/job', async (req, reply) => {
      if (!verifyInternalServiceToken(req.headers['x-service-token'])) return reply.code(401).send({ success: false });
      const parsed = job.safeParse(req.body);
      if (!parsed.success || parsed.data.tenantId !== req.headers['x-tenant-id']) return reply.code(400).send({ success: false });
      const { tenantId, input } = parsed.data;
      alsStore.set('tenantId', tenantId);
      enterTenantScope({ tenantId });
      const data = input.kind === 'TRANSFER' ? { counts: await transferRecords(prisma, parsed.data) }
        : await exportProfiles(prisma, parsed.data);
      if (input.kind === 'TRANSFER') {
        for (const entity of ['account','lead','deal','contact','data-quality'] as const) {
          void invalidateListCache(entity, tenantId);
        }
      }
      return reply.header('cache-control','no-store').send({ success: true, data });
    });
  }, { prefix: '/api/v1' });
}
