import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, selfOnly, tenantOf } from './types.js';
import {
  eventsForRecord,
  findConflicts,
  getAvailability,
  pullCalendar,
  pushEventCreate,
  pushEventDelete,
  pushEventUpdate,
} from '../services/calendar.service.js';

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function calendarConnFor(deps: ServiceDeps, tenantId: string, userId: string) {
  return deps.prisma.calendarConnection.findFirst({ where: { tenantId, userId } });
}

export function registerCalendarRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const { prisma } = deps;

  // Events in a window, for the calendar view.
  app.get('/calendar/events', async (req, reply) => {
    const tenantId = tenantOf(req);
    const q = req.query as { from?: string; to?: string; userId?: string };
    if (q.userId) {
      const mine = selfOnly(req, reply, q.userId);
      if (!mine) return reply;
    }
    const from = parseDate(q.from) ?? new Date(Date.now() - 7 * 86_400_000);
    const to = parseDate(q.to) ?? new Date(Date.now() + 30 * 86_400_000);
    const where: Record<string, unknown> = { tenantId, startsAt: { lt: to }, endsAt: { gt: from } };
    if (q.userId) where.userId = q.userId;
    return prisma.calendarEvent.findMany({ where, orderBy: { startsAt: 'asc' }, take: 250 });
  });

  // Events attached to a record: a meeting shows on the contact and on the deal.
  app.get('/records/:entity/:recordId/events', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { entity, recordId } = req.params as { entity: string; recordId: string };
    if (!['deal', 'contact', 'account', 'activity'].includes(entity)) {
      return fail(reply, 400, 'VALIDATION_ERROR', 'entity must be one of deal, contact, account, activity.');
    }
    const q = req.query as { from?: string; to?: string };
    return eventsForRecord(prisma, {
      tenantId,
      entity: entity as 'deal' | 'contact' | 'account' | 'activity',
      recordId,
      from: parseDate(q.from) ?? undefined,
      to: parseDate(q.to) ?? undefined,
    });
  });

  // Create an event locally and push it to the provider (two-way sync).
  app.post('/calendar/events', async (req, reply) => {
    const tenantId = tenantOf(req);
    const body = (req.body ?? {}) as {
      userId?: string;
      subject?: string;
      description?: string;
      location?: string;
      startsAt?: string;
      endsAt?: string;
      attendees?: Array<{ email: string; name?: string }>;
      dealId?: string | null;
      contactId?: string | null;
      accountId?: string | null;
      activityId?: string | null;
      force?: boolean;
    };
    if (!body.userId || !body.subject) return fail(reply, 400, 'VALIDATION_ERROR', 'userId and subject are required.');
    const mine = selfOnly(req, reply, body.userId);
    if (!mine) return reply;
    const startsAt = parseDate(body.startsAt);
    const endsAt = parseDate(body.endsAt);
    if (!startsAt || !endsAt) return fail(reply, 400, 'VALIDATION_ERROR', 'startsAt and endsAt must be ISO timestamps.');
    if (endsAt <= startsAt) return fail(reply, 400, 'VALIDATION_ERROR', 'endsAt must be after startsAt.');

    const conn = await calendarConnFor(deps, tenantId, mine);
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');

    const attendeeEmails = (body.attendees ?? []).map((a) => a.email);
    const conflicts = await findConflicts(prisma, { tenantId, startsAt, endsAt, attendeeEmails, userId: body.userId });
    if (conflicts.length && !body.force) {
      return reply.code(409).send({
        success: false,
        error: {
          code: 'CALENDAR_CONFLICT',
          message: `${conflicts.length} existing event(s) overlap this time.`,
          conflicts: conflicts.map((c: any) => ({ id: c.id, subject: c.subject, startsAt: c.startsAt, endsAt: c.endsAt })),
        },
      });
    }

    const created = await pushEventCreate(prisma, deps.calendarProviderFor(conn as any), conn as any, {
      subject: body.subject,
      description: body.description ?? null,
      location: body.location ?? null,
      startsAt,
      endsAt,
      attendees: body.attendees ?? [],
      dealId: body.dealId ?? null,
      contactId: body.contactId ?? null,
      accountId: body.accountId ?? null,
      activityId: body.activityId ?? null,
    });
    return reply.code(201).send(created);
  });

  app.patch('/calendar/events/:id', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as any;
    const row = await prisma.calendarEvent.findFirst({ where: { tenantId, id } });
    if (!row) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Calendar event not found.');
    const conn = await calendarConnFor(deps, tenantId, row.userId);
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');
    const patch: any = { ...body };
    if (body.startsAt) patch.startsAt = parseDate(body.startsAt);
    if (body.endsAt) patch.endsAt = parseDate(body.endsAt);
    const updated = await pushEventUpdate(prisma, deps.calendarProviderFor(conn as any), conn as any, { id, patch });
    if (!updated) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Calendar event not found.');
    return updated;
  });

  app.delete('/calendar/events/:id', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { id } = req.params as { id: string };
    const row = await prisma.calendarEvent.findFirst({ where: { tenantId, id } });
    if (!row) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Calendar event not found.');
    const conn = await calendarConnFor(deps, tenantId, row.userId);
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');
    await pushEventDelete(prisma, deps.calendarProviderFor(conn as any), conn as any, id);
    return { success: true };
  });

  // Conflict check for a proposed time.
  app.post('/calendar/conflicts', async (req) => {
    const tenantId = tenantOf(req);
    const body = (req.body ?? {}) as { startsAt?: string; endsAt?: string; attendeeEmails?: string[]; userId?: string; excludeEventId?: string };
    const startsAt = parseDate(body.startsAt);
    const endsAt = parseDate(body.endsAt);
    if (!startsAt || !endsAt) return { conflicts: [], error: 'startsAt and endsAt must be ISO timestamps.' };
    const conflicts = await findConflicts(prisma, {
      tenantId,
      startsAt,
      endsAt,
      attendeeEmails: body.attendeeEmails,
      userId: body.userId ?? null,
      excludeEventId: body.excludeEventId ?? null,
    });
    return {
      hasConflict: conflicts.length > 0,
      conflicts: conflicts.map((c: any) => ({ id: c.id, subject: c.subject, startsAt: c.startsAt, endsAt: c.endsAt })),
    };
  });

  // Free/busy plus bookable slots for a window.
  app.get('/calendar/availability', async (req, reply) => {
    const tenantId = tenantOf(req);
    const q = req.query as { from?: string; to?: string; attendees?: string; userId?: string; slotMinutes?: string };
    const from = parseDate(q.from);
    const to = parseDate(q.to);
    if (!from || !to) return fail(reply, 400, 'VALIDATION_ERROR', 'from and to must be ISO timestamps.');
    const availability = await getAvailability(prisma, {
      tenantId,
      from,
      to,
      attendeeEmails: q.attendees ? q.attendees.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      userId: q.userId ?? null,
      slotMinutes: q.slotMinutes ? parseInt(q.slotMinutes, 10) : undefined,
    });
    return availability;
  });

  // Provider → CRM pull on demand (the poller calls the same code path).
  app.post('/calendar/pull', async (req, reply) => {
    const tenantId = tenantOf(req);
    const body = (req.body ?? {}) as { userId?: string; from?: string; to?: string };
    if (!body.userId) return fail(reply, 400, 'VALIDATION_ERROR', 'userId is required.');
    const mine = selfOnly(req, reply, body.userId);
    if (!mine) return reply;
    const conn = await calendarConnFor(deps, tenantId, mine);
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');
    const from = parseDate(body.from) ?? new Date(Date.now() - 7 * 86_400_000);
    const to = parseDate(body.to) ?? new Date(Date.now() + 30 * 86_400_000);
    return pullCalendar(prisma, deps.calendarProviderFor(conn as any), conn as any, { from, to }, deps.resolveRecord, deps.resolveActivity);
  });
}
