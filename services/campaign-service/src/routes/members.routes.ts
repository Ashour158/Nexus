import { ineligibleAddresses } from '../services/eligibility.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { enterTenantScope, verifyInternalServiceToken, PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createMembersService } from '../services/members.service.js';

const CampaignId = z.object({ id: z.string().cuid() });
const MemberParams = z.object({ id: z.string().cuid(), memberId: z.string().cuid() });

const MemberEntity = z.enum(['LEAD', 'CONTACT']);
const MemberItem = z.object({
  entityType: MemberEntity,
  entityId: z.string().min(1),
  email: z.string().email(),
});
const AddBody = z.object({ members: z.array(MemberItem).min(1).max(5000) });

const ListQuery = z.object({
  memberId: z.string().cuid().optional(),
  status: z.enum(['PENDING', 'SENT', 'OPENED', 'CLICKED', 'BOUNCED', 'UNSUBSCRIBED', 'CONVERTED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const tenantOf = (request: unknown) => (request as { user: { tenantId: string } }).user.tenantId;
const notFound = (reply: any, request: any) =>
  reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });

export async function registerMembersRoutes(
  app: FastifyInstance,
  members: ReturnType<typeof createMembersService>
) {
  app.get('/api/v1/internal/campaigns/eligibility/:memberId', async (request, reply) => {
    if (!verifyInternalServiceToken(request.headers['x-service-token'])) return reply.code(401).send({ success: false });
    const tenantId = request.headers['x-tenant-id'];
    if (typeof tenantId !== 'string' || !tenantId) return reply.code(400).send({ success: false });
    enterTenantScope({ tenantId });
    const { memberId } = z.object({ memberId: z.string().cuid() }).parse(request.params);
    return { success: true, data: await members.eligibility(tenantId, memberId) };
  });

  app.get('/api/v1/campaigns/:id/members', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = CampaignId.parse(request.params);
    const q = ListQuery.parse(request.query);
    const data = await members.list(tenantOf(request), id, q.status, q.page, q.limit, q.memberId);
    return reply.send({ success: true, data: data.items, pagination: data.pagination });
  });

  app.post('/api/v1/campaigns/:id/members/exclusions', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async request => {
    CampaignId.parse(request.params);
    if ((request.body as {members?: unknown})?.members) {
      const { members: candidates } = AddBody.parse(request.body);
      const tenant = tenantOf(request);
      const blocked = await ineligibleAddresses(tenant, candidates);
      const suppressed = await members.excluded(tenant, candidates.map(member => member.email));
      return { success: true, data: { denied: blocked, suppressed } };
    }
    const emails = z.array(z.string().email()).max(5000).parse((request.body as { emails?: unknown })?.emails);
    return { success: true, data: await members.excluded(tenantOf(request), emails) };
  });

  app.post('/api/v1/campaigns/:id/members', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = CampaignId.parse(request.params);
    const body = AddBody.parse(request.body);
    const result = await members.add(tenantOf(request), id, body.members);
    if ('error' in result) return notFound(reply, request);
    return reply.code(201).send({ success: true, data: result });
  });

  // Bulk import — same shape as add; kept as a distinct endpoint per spec.
  app.post('/api/v1/campaigns/:id/members/import', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = CampaignId.parse(request.params);
    const body = AddBody.parse(request.body);
    const result = await members.add(tenantOf(request), id, body.members);
    if ('error' in result) return notFound(reply, request);
    return reply.code(201).send({ success: true, data: result });
  });

  app.post('/api/v1/campaigns/:id/members/:memberId/disposition', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id, memberId } = MemberParams.parse(request.params);
    const { status } = z.object({ status: z.enum(['BOUNCED','UNSUBSCRIBED']) }).parse(request.body);
    if (!await members.disposition(tenantOf(request), id, memberId, status)) return notFound(reply, request);
    return reply.send({ success: true, data: { memberId, status } });
  });

  app.delete('/api/v1/campaigns/:id/members/:memberId', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id, memberId } = MemberParams.parse(request.params);
    const result = await members.remove(tenantOf(request), id, memberId);
    if (result.error === 'LOCKED') return reply.code(409).send({ success: false, error: { message: 'Delivery history must be retained.' } });
    if ('error' in result) return notFound(reply, request);
    return reply.send({ success: true, data: result });
  });
}
