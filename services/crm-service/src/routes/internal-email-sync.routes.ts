/**
 * Internal lookups for email-sync.
 *
 * The sync links every synced message and meeting to a contact, a deal and an
 * activity. It has no user, so the end-user routes cannot serve it: they answer
 * a service caller with 401, and the client used to read that as "no contact
 * matched" - which is how the activity timeline stayed empty while the sync
 * reported success.
 *
 * What these routes are allowed to do is deliberately narrow:
 *   - tenant-scoped, never user-scoped: the sync is acting for the tenant;
 *   - reachable only with `x-service-token`, like the rest of this file;
 *   - exact match on a normalised email through the blind index, never a search
 *     (a free query string would let any service enumerate a tenant's contacts);
 *   - minimum projection: who this is and what it links to, never the record.
 *
 * Record-sharing filters stay on the human routes, untouched. They answer "may
 * this person see this record"; an internal caller is asking "does this tenant
 * have a contact at this address".
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { computeBlindIndex } from '@nexus/security';
import type { CrmPrisma } from '../prisma.js';

const ByEmailQuery = z.object({ email: z.string().min(3).max(320) });

const WindowQuery = z.object({
  start: z.string().datetime(),
  end: z.string().datetime(),
});

const ContactParams = z.object({ contactId: z.string().min(1).max(64) });

function verifyServiceToken(req: FastifyRequest): boolean {
  const token = req.headers['x-service-token'];
  const expected = process.env.INTERNAL_SERVICE_TOKEN;
  return Boolean(expected && token === expected);
}

function tenantIdFromRequest(req: FastifyRequest): string | null {
  const raw = req.headers['x-tenant-id'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export async function registerInternalEmailSyncRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma
): Promise<void> {
  await app.register(
    async (r) => {
      /**
       * Exact contact match by email. Returns null when the tenant has no
       * contact at that address - a different answer from "the lookup failed".
       */
      r.get('/internal/contacts/by-email', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'TENANT_REQUIRED' } });
        }
        const parsed = ByEmailQuery.safeParse(request.query);
        if (!parsed.success) {
          return reply.code(400).send({ success: false, error: { code: 'BAD_REQUEST' } });
        }
        // The raw `email` column may hold randomized ciphertext, so the lookup
        // goes through the deterministic blind index - the same key the contact
        // write path uses to enforce per-tenant email uniqueness.
        const emailHash = computeBlindIndex(parsed.data.email);
        const contact = await prisma.contact.findFirst({
          where: { tenantId, emailHash },
          select: { id: true, firstName: true, lastName: true, accountId: true, ownerId: true },
        });
        return reply.send({
          success: true,
          data: contact
            ? {
                contactId: contact.id,
                displayName: `${contact.firstName} ${contact.lastName}`.trim(),
                accountId: contact.accountId,
                ownerId: contact.ownerId,
              }
            : null,
        });
      });

      /** The deals a contact is attached to, with just enough to pick one. */
      r.get('/internal/contacts/:contactId/deals', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'TENANT_REQUIRED' } });
        }
        const params = ContactParams.safeParse(request.params);
        if (!params.success) {
          return reply.code(400).send({ success: false, error: { code: 'BAD_REQUEST' } });
        }
        const links = await prisma.dealContact.findMany({
          where: { tenantId, contactId: params.data.contactId },
          select: { deal: { select: { id: true, status: true, stage: { select: { name: true } } } } },
          take: 25,
        });
        return reply.send({
          success: true,
          data: links.map((link) => ({
            id: link.deal.id,
            status: link.deal.status,
            stage: link.deal.stage?.name ?? null,
          })),
        });
      });

      /**
       * Activities in a calendar window that carry a provider event id, so a
       * pulled meeting can attach to the activity that was pushed out.
       */
      r.get('/internal/meetings/calendar', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'TENANT_REQUIRED' } });
        }
        const parsed = WindowQuery.safeParse(request.query);
        if (!parsed.success) {
          return reply.code(400).send({ success: false, error: { code: 'BAD_REQUEST' } });
        }
        const rows = await prisma.activity.findMany({
          where: {
            tenantId,
            externalCalendarEventId: { not: null },
            startDate: { gte: new Date(parsed.data.start), lte: new Date(parsed.data.end) },
          },
          select: { id: true, externalCalendarEventId: true },
          take: 500,
        });
        return reply.send({
          success: true,
          data: rows.map((row) => ({ id: row.id, externalCalendarEventId: row.externalCalendarEventId })),
        });
      });
    },
    { prefix: '/api/v1' }
  );
}
