import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { requirePermission, PERMISSIONS } from '@nexus/service-utils';
import { z } from 'zod';
import { buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { canAccessRecord, filterReadableRecords } from '../lib/sharing.js';
import { getReadBlockedFields } from '../lib/write-guards.js';
import type { CrmPrisma } from '../prisma.js';

const permissions = {
  account: PERMISSIONS.ACCOUNTS.READ,
  contact: PERMISSIONS.CONTACTS.READ,
  lead: PERMISSIONS.LEADS.READ,
  deal: PERMISSIONS.DEALS.READ,
} as const;
const referenceIds = z.object({ ids: z.string().max(4096).regex(/^[a-zA-Z0-9_-]+(?:,[a-zA-Z0-9_-]+){0,99}$/) });
const key = z.object({ id: z.string().min(1).max(128) });

// A deep link or a foreign key isn't proof of access. Resolve visibility before
// the UI loads related collections. The normal record routes still authorize
// every operation independently, including after a sharing change.
export function registerRecordVisibility(app: FastifyInstance, prisma: CrmPrisma) {
  // One scoped lookup per register page instead of loading a complete account
  // (with contacts and financial fields) for each foreign key on the board.
  app.get('/api/v1/accounts/reference-labels', {
    preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ),
  }, async (request, reply) => {
    const jwt = request.user as JwtPayload;
    const token = request.headers.authorization;
    const { ids } = referenceIds.parse(request.query);
    const access = await buildReadAccessContext(jwt, 'account', token, prisma, { requireCompleteTeam: true });
    const hidden = await getReadBlockedFields(prisma, jwt.tenantId, 'account', access.roles);
    reply.header('cache-control', 'private, no-store');
    if (hidden.has('name') || hidden.has('id')) return reply.send({ success:true, data:[] });
    const accounts = await prisma.account.findMany({
      where: { tenantId:jwt.tenantId, id:{in:ids.split(',')}, deletedAt:null, AND:[access.ownershipWhere] },
      select: { id:true, ownerId:true, territoryId:true, name:true },
    });
    const visible = await filterReadableRecords(prisma, jwt.tenantId, jwt, 'account', accounts,
      access.teamIds ?? await resolveSubordinateIds(jwt, token));
    return reply.send({ success:true, data:visible.map(({id,name}) => ({id,name})) });
  });

  app.get('/api/v1/contacts/reference-labels', {
    preHandler: requirePermission(PERMISSIONS.CONTACTS.READ),
  }, async (request, reply) => {
    const jwt = request.user as JwtPayload;
    const token = request.headers.authorization;
    const { ids } = referenceIds.parse(request.query);
    const access = await buildReadAccessContext(jwt, 'contact', token, prisma, { requireCompleteTeam: true });
    const hidden = await getReadBlockedFields(prisma, jwt.tenantId, 'contact', access.roles);
    reply.header('cache-control', 'private, no-store');
    if (hidden.has('id') || (hidden.has('firstName') && hidden.has('lastName'))) {
      return reply.send({ success: true, data: [] });
    }
    const contacts = await prisma.contact.findMany({
      where: { tenantId: jwt.tenantId, id: { in: ids.split(',') }, deletedAt: null, AND: [access.ownershipWhere] },
      select: { id: true, ownerId: true, firstName: true, lastName: true },
    });
    const visible = await filterReadableRecords(prisma, jwt.tenantId, jwt, 'contact', contacts,
      access.teamIds ?? await resolveSubordinateIds(jwt, token));
    const data = visible.flatMap(row => {
      const name = [hidden.has('firstName') ? null : row.firstName, hidden.has('lastName') ? null : row.lastName]
        .filter(Boolean).join(' ').trim();
      return name ? [{ id: row.id, name }] : [];
    });
    return reply.send({ success: true, data });
  });

  const visibility = (resource: keyof typeof permissions) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = key.parse(request.params);
      const jwt = request.user as JwtPayload;
      const token = request.headers.authorization;
      const access = await buildReadAccessContext(jwt, resource, token, prisma, { requireCompleteTeam: true });
      const where = { id, tenantId: jwt.tenantId, deletedAt: null, AND: [access.ownershipWhere] };
      const select = { id: true, ownerId: true, territoryId: true } as const;
      const row = resource === 'contact'
        ? await prisma.contact.findFirst({ where, select: { id: true, ownerId: true } })
        : resource === 'account'
          ? await prisma.account.findFirst({ where, select })
          : resource === 'lead'
            ? await prisma.lead.findFirst({ where, select })
            : await prisma.deal.findFirst({ where, select });
      const readable = !!row && await canAccessRecord(prisma, jwt.tenantId, jwt, resource, row,
        'read', access.teamIds ?? await resolveSubordinateIds(jwt, token));
      return reply.header('cache-control', 'private, no-store').send({ success: true, data: { readable } });
    };
  app.get('/api/v1/leads/:id/visibility', { preHandler: requirePermission(permissions.lead) }, visibility('lead'));
  app.get('/api/v1/accounts/:id/visibility', { preHandler: requirePermission(permissions.account) }, visibility('account'));
  app.get('/api/v1/contacts/:id/visibility', { preHandler: requirePermission(permissions.contact) }, visibility('contact'));
  app.get('/api/v1/deals/:id/visibility', { preHandler: requirePermission(permissions.deal) }, visibility('deal'));
}
