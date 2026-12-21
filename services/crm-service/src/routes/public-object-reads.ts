import { activityVisibility } from '../lib/private-coaching.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { runInTenantScope, verifyInternalServiceToken, NexusError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

type Page = {
  where: { tenantId: string; id?: string | { gt: string } };
  take: number;
  orderBy: { id: 'asc' };
};

const query = z.object({
  limit: z.coerce.number().int().min(1).max(201).default(26),
  afterId: z.string().min(1).max(200).optional(),
}).strict();

/** Closed projections. Never return an unrestricted ORM model through the integration gateway. */
export async function registerPublicObjectReads(app: FastifyInstance, prisma: CrmPrisma) {
  const resources = {
    accounts: (args: Page) => prisma.account.findMany({
      ...args, where: { deletedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        ownerId: true, name: true, website: true, industry: true, type: true, status: true, country: true, city: true, currency: true },
    }),
    contacts: (args: Page) => prisma.contact.findMany({
      ...args, where: { deletedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        ownerId: true, accountId: true, firstName: true, lastName: true, jobTitle: true, email: true, phone: true, mobile: true, doNotEmail: true, doNotCall: true },
    }),
    deals: (args: Page) => prisma.deal.findMany({
      ...args, where: { deletedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        ownerId: true, accountId: true, name: true, stageId: true, pipelineId: true, amount: true, currency: true, status: true, probability: true, expectedCloseDate: true, actualCloseDate: true },
    }),
    leads: (args: Page) => prisma.lead.findMany({
      ...args, where: { deletedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        ownerId: true, firstName: true, lastName: true, email: true, company: true, jobTitle: true, source: true, status: true, phone: true, convertedAt: true },
    }),
    activities: (args: Page) => prisma.activity.findMany({
      ...args, where: { deletedAt: null, ...activityVisibility(), ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        ownerId: true, type: true, subject: true, status: true, priority: true, dueDate: true, startDate: true, endDate: true, leadId: true, contactId: true, accountId: true, dealId: true },
    }),
    notes: (args: Page) => prisma.note.findMany({
      ...args, where: { deletedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        authorId: true, content: true, isPinned: true, contactId: true, accountId: true, dealId: true, leadId: true, entityType: true, entityId: true },
    }),
  };
  const params = z.object({ id: z.string().min(1).max(200) });
  const handle = async (req: FastifyRequest, resource: keyof typeof resources, id?: string) => {
    if (!verifyInternalServiceToken(req.headers['x-service-token'])) throw new NexusError('UNAUTHORIZED', 'Invalid service token', 401);
    const tenantId = req.headers['x-tenant-id'];
    if (typeof tenantId !== 'string' || !tenantId.trim()) throw new NexusError('BAD_REQUEST', 'Tenant required', 400);
    const { limit, afterId } = query.parse(req.query);
    const rows = await runInTenantScope({ tenantId }, async () => {
      // Service tokens carry no CRM role. An explicit field denial in this
      // workspace therefore takes priority over a token's object read scope.
      const denials = await prisma.fieldPermission.findMany({
        where:{tenantId,deletedAt:null,canRead:false,module:{
          in:[resource, resource === 'activities' ? 'activity' : resource.slice(0,-1)], mode:'insensitive',
        }}, select:{ field:true },
      });
      const hidden = new Set(denials.map(item => item.field.toLowerCase()));
      if (hidden.has('*') || hidden.has('id')) throw new NexusError('FORBIDDEN','Object unavailable',403);
      const result = await resources[resource]({
      where: { tenantId, ...(id ? { id } : afterId ? { id: { gt: afterId } } : {}) },
      take: id ? 1 : limit, orderBy: { id: 'asc' },
      });
      return result.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => {
        if (hidden.has(key.toLowerCase())) return false;
        if (resource !== 'contacts') return true;
        if (key === 'email') return 'doNotEmail' in row && row.doNotEmail === false;
        if (key === 'phone' || key === 'mobile') return 'doNotCall' in row && row.doNotCall === false;
        return true;
      })));
    });
    if (id && !rows.length) throw new NexusError('NOT_FOUND', 'Record not found', 404);
    return { success: true, data: id ? rows[0] : rows };
  };

  app.get('/api/v1/internal/public/objects/accounts', async req => handle(req, 'accounts'));
  app.get('/api/v1/internal/public/objects/accounts/:id', async req => handle(req, 'accounts', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/contacts', async req => handle(req, 'contacts'));
  app.get('/api/v1/internal/public/objects/contacts/:id', async req => handle(req, 'contacts', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/deals', async req => handle(req, 'deals'));
  app.get('/api/v1/internal/public/objects/deals/:id', async req => handle(req, 'deals', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/leads', async req => handle(req, 'leads'));
  app.get('/api/v1/internal/public/objects/leads/:id', async req => handle(req, 'leads', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/activities', async req => handle(req, 'activities'));
  app.get('/api/v1/internal/public/objects/activities/:id', async req => handle(req, 'activities', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/notes', async req => handle(req, 'notes'));
  app.get('/api/v1/internal/public/objects/notes/:id', async req => handle(req, 'notes', params.parse(req.params).id));
}
