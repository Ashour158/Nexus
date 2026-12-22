import { rawClientOf } from '@nexus/service-utils';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

const UpdateDealRoomSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  isPublished: z.boolean().optional(),
  buyerEmails: z.array(z.string()).optional(),
});

const CreateMutualActionItemSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().optional(),
  owner: z.enum(['rep', 'buyer']),
  ownerName: z.string().optional(),
  dueDate: z.string().optional(),
  position: z.number().optional(),
});

function newRoomSlug(): string {
  return randomBytes(16).toString('hex');
}

export async function registerDealRoomRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  /**
   * Raw (unscoped) client, used only by the public viewer below. The buyer
   * clicks a link and has no account and no tenant, so the unguessable slug is
   * the credential: the lookup binds app.deal_room_slug inside one transaction
   * and the policy in 20261211140000_deal_room_public_slug admits exactly that
   * one row. Everything else in this file runs on the scoped client.
   */
  pinClient: CrmPrisma = prisma
): Promise<void> {
  /** Public viewer — JWT skipped via `isPublicRoute` when published */
  app.get('/api/v1/deal-rooms/:slug/public', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    // No tenant is known here, so the tenant_isolation policy cannot match. Bind
    // the slug inside this one transaction: the deal_room_public_slug policy
    // admits exactly the room whose slug equals it, and nothing else.
    const room = await rawClientOf(pinClient).$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.deal_room_slug', $1, true)`, slug);
      // Decide published-ness BEFORE reading anything the room hangs off. The
      // policies that admit the deal, the documents and the items also require
      // the room to be published, so reading them first turns a draft room into
      // a 500 (a required relation comes back null) instead of the 404 the
      // handler means to return.
      const found = await tx.dealRoom.findUnique({
        where: { slug },
        select: { id: true, isPublished: true },
      });
      if (!found || !found.isPublished) return null;
      return tx.dealRoom.update({
        where: { id: found.id },
        data: { viewCount: { increment: 1 }, lastViewedAt: new Date() },
        include: {
          items: { orderBy: { position: 'asc' } },
          documents: { orderBy: { createdAt: 'desc' } },
          deal: { select: { name: true } },
        },
      });
    });
    if (!room) {
      return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found or not published', requestId: request.id } });
    }
    return reply.send({ success: true, data: room });
  });

  await app.register(
    async (r) => {
      r.get(
        '/deals/:dealId/room',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId } = request.params as { dealId: string };

          let room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
            include: {
              items: { orderBy: { position: 'asc' } },
              documents: { orderBy: { createdAt: 'desc' } },
              deal: { select: { name: true, accountId: true } },
            },
          });

          if (!room) {
            const deal = await prisma.deal.findFirst({
              where: { id: dealId, tenantId: jwt.tenantId },
              select: { name: true },
            });
            if (!deal) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal not found', requestId: request.id } });

            room = await prisma.dealRoom.create({
              data: {
                tenantId: jwt.tenantId,
                dealId,
                title: `${deal.name} — Deal Room`,
                slug: newRoomSlug(),
                isPublished: false,
              },
              include: {
                items: true,
                documents: true,
                deal: { select: { name: true, accountId: true } },
              },
            });
          }

          return reply.send({ success: true, data: room });
        }
      );

      r.patch(
        '/deals/:dealId/room',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId } = request.params as { dealId: string };
          const parsedBody = UpdateDealRoomSchema.safeParse(request.body);
          if (!parsedBody.success) {
            throw new ValidationError('Invalid body', parsedBody.error.flatten());
          }
          const body = parsedBody.data;

          const room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
          });
          if (!room) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found', requestId: request.id } });

          const data: Prisma.DealRoomUpdateInput = {};
          if (body.title !== undefined) data.title = body.title;
          if (body.isPublished !== undefined) data.isPublished = body.isPublished;
          if (body.buyerEmails !== undefined)
            data.buyerEmails = body.buyerEmails as unknown as Prisma.InputJsonValue;

          const updated = await prisma.dealRoom.update({
            where: { id: room.id },
            data,
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.post(
        '/deals/:dealId/room/items',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId } = request.params as { dealId: string };
          const parsedBody = CreateMutualActionItemSchema.safeParse(request.body);
          if (!parsedBody.success) {
            throw new ValidationError('Invalid body', parsedBody.error.flatten());
          }
          const body = parsedBody.data;

          const room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
            select: { id: true },
          });
          if (!room) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found', requestId: request.id } });

          const item = await prisma.mutualActionItem.create({
            data: {
              tenantId: jwt.tenantId,
              dealRoomId: room.id,
              title: body.title,
              owner: body.owner,
              position: body.position ?? 0,
              ...(body.description !== undefined && { description: body.description }),
              ...(body.ownerName !== undefined && { ownerName: body.ownerName }),
              ...(body.dueDate ? { dueDate: new Date(body.dueDate) } : {}),
            },
          });
          return reply.code(201).send({ success: true, data: item });
        }
      );

      r.patch(
        '/deals/:dealId/room/items/:itemId',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId, itemId } = request.params as { dealId: string; itemId: string };
          const body = request.body as {
            title?: string;
            completedAt?: string | null;
            dueDate?: string | null;
            position?: number;
          };

          const room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
            select: { id: true },
          });
          if (!room) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found', requestId: request.id } });

          const item = await prisma.mutualActionItem.findFirst({
            where: { id: itemId, dealRoomId: room.id },
          });
          if (!item) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Item not found', requestId: request.id } });

          const data: Prisma.MutualActionItemUpdateInput = {};
          if (body.title !== undefined) data.title = body.title;
          if (body.position !== undefined) data.position = body.position;
          if (body.completedAt === null) data.completedAt = null;
          else if (body.completedAt !== undefined) data.completedAt = new Date(body.completedAt);
          if (body.dueDate === null) data.dueDate = null;
          else if (body.dueDate !== undefined) data.dueDate = new Date(body.dueDate);

          const updated = await prisma.mutualActionItem.update({
            where: { id: itemId },
            data,
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.delete(
        '/deals/:dealId/room/items/:itemId',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId, itemId } = request.params as { dealId: string; itemId: string };

          const room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
            select: { id: true },
          });
          if (!room) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found', requestId: request.id } });

          const item = await prisma.mutualActionItem.findFirst({
            where: { id: itemId, dealRoomId: room.id },
          });
          if (!item) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Item not found', requestId: request.id } });

          await prisma.mutualActionItem.update({ where: { id: itemId }, data: { deletedAt: new Date() } });
          return reply.send({ success: true });
        }
      );

      r.post(
        '/deals/:dealId/room/documents',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId } = request.params as { dealId: string };
          const parsed = z.object({
            name: z.string().trim().min(1).max(250),
            url: z.string().trim().max(2048).url().refine(value => {
              try {
                const url = new URL(value);
                return url.protocol === 'https:' && !url.username && !url.password;
              } catch { return false; }
            }),
            fileType: z.string().max(120).optional(),
          }).safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Provide a valid document name and HTTPS URL.');
          const body = parsed.data;

          const room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
            select: { id: true },
          });
          if (!room) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found', requestId: request.id } });

          const doc = await prisma.dealRoomDocument.create({
            data: {
              tenantId: jwt.tenantId,
              dealRoomId: room.id,
              name: body.name,
              url: body.url,
              uploadedBy: jwt.sub,
              ...(body.fileType !== undefined && { fileType: body.fileType }),
            },
          });
          return reply.code(201).send({ success: true, data: doc });
        }
      );

      r.delete(
        '/deals/:dealId/room/documents/:docId',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { dealId, docId } = request.params as { dealId: string; docId: string };

          const room = await prisma.dealRoom.findFirst({
            where: { dealId, tenantId: jwt.tenantId },
            select: { id: true },
          });
          if (!room) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal room not found', requestId: request.id } });

          const doc = await prisma.dealRoomDocument.findFirst({
            where: { id: docId, dealRoomId: room.id },
          });
          if (!doc) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Document not found', requestId: request.id } });

          await prisma.dealRoomDocument.update({ where: { id: docId }, data: { deletedAt: new Date() } });
          return reply.send({ success: true });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
