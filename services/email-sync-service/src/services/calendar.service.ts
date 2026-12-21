import { CalendarProvider, EventWriteInput, ProviderAttendee } from '../providers/calendar.provider.js';
import { Db } from './threading.service.js';

export interface CalendarRecordResolver {
  (tenantId: string, email: string): Promise<{ contactId: string | null; dealId: string | null; accountId: string | null } | null>;
}

/**
 * Resolve the CRM Activity that owns a provider event. The CRM stores the
 * provider's event id on Activity.externalCalendarEventId when a meeting is
 * pushed to the calendar, so a pulled event can be matched back to it.
 */
export interface CalendarActivityResolver {
  (tenantId: string, event: { externalId: string; iCalUid: string | null; startsAt: Date; subject: string }): Promise<string | null>;
}

export interface CalendarConn {
  tenantId: string;
  userId: string;
  provider: string;
  calendarId: string;
}

export interface PullResult {
  fetched: number;
  created: number;
  updated: number;
  attached: number;
  /** Events newly matched to a CRM activity. */
  linkedToActivity: number;
  /**
   * Meetings that could not be linked because the CRM lookup itself failed.
   * Counted apart from "no contact matched", so a calendar pointed at a dead
   * CRM cannot report a clean pull.
   */
  resolveFailures: number;
}

function attendeeEmails(attendees: ProviderAttendee[]): string[] {
  return attendees.map((a) => a.email?.toLowerCase()).filter((e): e is string => Boolean(e));
}

/**
 * Pull provider events into CalendarEvent rows (provider → CRM), keyed by
 * (tenantId, provider, calendarId, externalId) so a re-sync never duplicates.
 * Local record links (dealId/contactId/accountId) survive a re-pull; when a row
 * has no link yet, attendees are resolved to a contact and its deal.
 */
export async function pullCalendar(
  prisma: Db,
  provider: CalendarProvider,
  conn: CalendarConn,
  window: { from: Date; to: Date },
  resolveRecord?: CalendarRecordResolver,
  resolveActivity?: CalendarActivityResolver,
  log?: { error?: (...a: unknown[]) => void }
): Promise<PullResult> {
  const events = await provider.listEvents(window);
  const result: PullResult = { fetched: events.length, created: 0, updated: 0, attached: 0, linkedToActivity: 0, resolveFailures: 0 };

  for (const evt of events) {
    const existing = await prisma.calendarEvent.findUnique({
      where: {
        tenantId_provider_calendarId_externalId: {
          tenantId: conn.tenantId,
          provider: conn.provider,
          calendarId: conn.calendarId,
          externalId: evt.externalId,
        },
      },
    });

    if (existing && existing.userId !== conn.userId) continue;
    if (existing?.externalUpdatedAt && evt.updatedAt && evt.updatedAt < existing.externalUpdatedAt) continue;
    // Deleted instances may contain only an id. Preserve the original event's
    // time, attendees and CRM links and ignore stale or unversioned resurrections.
    if (evt.status === 'CANCELLED') {
      if (existing) {
        await prisma.calendarEvent.update({
          where: { id: existing.id, tenantId: conn.tenantId, userId: conn.userId, externalUpdatedAt: existing.externalUpdatedAt },
          data: { status: 'CANCELLED', externalUpdatedAt: evt.updatedAt ?? existing.externalUpdatedAt ?? new Date() },
        });
        result.updated += 1;
      }
      continue;
    }
    if (existing?.status === 'CANCELLED' && (!evt.updatedAt || evt.updatedAt <= existing.externalUpdatedAt)) continue;

    const base = {
      iCalUid: evt.iCalUid,
      subject: evt.subject,
      description: evt.description,
      location: evt.location,
      startsAt: evt.startsAt,
      endsAt: evt.endsAt,
      allDay: evt.allDay,
      status: evt.status,
      organizer: evt.organizer,
      attendees: evt.attendees as unknown as object,
      externalUpdatedAt: evt.updatedAt,
    };

    if (existing) {
      // Backfill the activity link when the meeting was pushed to the calendar
      // after the event was first pulled, or when the link was added later.
      let activityId: string | null = existing.activityId ?? null;
      if (!activityId && resolveActivity) {
        activityId = await resolveActivity(conn.tenantId, {
          externalId: evt.externalId,
          iCalUid: evt.iCalUid,
          startsAt: evt.startsAt,
          subject: evt.subject,
        }).catch((err: unknown) => {
          result.resolveFailures += 1;
          log?.error?.(
            { tenantId: conn.tenantId, externalId: evt.externalId, error: err instanceof Error ? err.message : String(err) },
            'calendar-sync could not resolve the activity for a meeting'
          );
          return null;
        });
        if (activityId) result.linkedToActivity += 1;
      }
      await prisma.calendarEvent.update({ where: { id: existing.id, tenantId: conn.tenantId, userId: conn.userId, externalUpdatedAt: existing.externalUpdatedAt }, data: { ...base, ...(activityId ? { activityId } : {}) } });
      result.updated += 1;
      continue;
    }

    let links: { contactId: string | null; dealId: string | null; accountId: string | null } = {
      contactId: null,
      dealId: null,
      accountId: null,
    };
    if (resolveRecord) {
      for (const email of attendeeEmails(evt.attendees)) {
        const resolved = await resolveRecord(conn.tenantId, email).catch((err: unknown) => {
          result.resolveFailures += 1;
          log?.error?.(
            { tenantId: conn.tenantId, attendee: email, externalId: evt.externalId, error: err instanceof Error ? err.message : String(err) },
            'calendar-sync could not resolve the contact for a meeting attendee'
          );
          return null;
        });
        if (resolved?.contactId) {
          links = resolved;
          break;
        }
      }
    }
    if (links.contactId) result.attached += 1;

    let activityId: string | null = null;
    if (resolveActivity) {
      activityId = await resolveActivity(conn.tenantId, {
        externalId: evt.externalId,
        iCalUid: evt.iCalUid,
        startsAt: evt.startsAt,
        subject: evt.subject,
      }).catch((err: unknown) => {
        result.resolveFailures += 1;
        log?.error?.(
          { tenantId: conn.tenantId, externalId: evt.externalId, error: err instanceof Error ? err.message : String(err) },
          'calendar-sync could not resolve the activity for a meeting'
        );
        return null;
      });
      if (activityId) result.linkedToActivity += 1;
    }

    await prisma.calendarEvent.create({
      data: {
        tenantId: conn.tenantId,
        userId: conn.userId,
        provider: conn.provider,
        calendarId: conn.calendarId,
        externalId: evt.externalId,
        source: 'provider',
        contactId: links.contactId,
        dealId: links.dealId,
        accountId: links.accountId,
        activityId,
        ...base,
      },
    });
    result.created += 1;
  }

  await prisma.calendarConnection.updateMany({
    where: { tenantId: conn.tenantId, userId: conn.userId, provider: conn.provider, calendarId: conn.calendarId },
    data: { lastSyncAt: new Date() },
  });

  return result;
}

/** Local → provider: create an event in the calendar and store it. */
export async function pushEventCreate(
  prisma: Db,
  provider: CalendarProvider,
  conn: CalendarConn,
  input: EventWriteInput & { dealId?: string | null; contactId?: string | null; accountId?: string | null; activityId?: string | null }
) {
  const created = await provider.createEvent(input);
  return prisma.calendarEvent.create({
    data: {
      tenantId: conn.tenantId,
      userId: conn.userId,
      provider: conn.provider,
      calendarId: conn.calendarId,
      externalId: created.externalId,
      iCalUid: created.iCalUid,
      subject: created.subject,
      description: created.description,
      location: created.location,
      startsAt: created.startsAt,
      endsAt: created.endsAt,
      allDay: created.allDay,
      status: created.status,
      organizer: created.organizer,
      attendees: created.attendees as unknown as object,
      externalUpdatedAt: created.updatedAt,
      source: 'local',
      dealId: input.dealId ?? null,
      contactId: input.contactId ?? null,
      accountId: input.accountId ?? null,
      activityId: input.activityId ?? null,
    },
  });
}

/** Local → provider: update an event that lives in the provider. */
export async function pushEventUpdate(
  prisma: Db,
  provider: CalendarProvider,
  conn: CalendarConn,
  input: { id: string; patch: Partial<EventWriteInput> & { dealId?: string | null; contactId?: string | null; status?: string } }
) {
  const row = await prisma.calendarEvent.findFirst({ where: { tenantId: conn.tenantId, userId: conn.userId, provider: conn.provider, calendarId: conn.calendarId, id: input.id } });
  if (!row) return null;
  const { dealId, contactId, status, ...providerPatch } = input.patch;
  const updated = await provider.updateEvent(row.externalId, providerPatch);
  return prisma.calendarEvent.update({
    where: { id: row.id },
    data: {
      subject: updated.subject,
      description: updated.description,
      location: updated.location,
      startsAt: updated.startsAt,
      endsAt: updated.endsAt,
      status: status ?? updated.status,
      attendees: updated.attendees as unknown as object,
      externalUpdatedAt: updated.updatedAt,
      ...(dealId !== undefined ? { dealId } : {}),
      ...(contactId !== undefined ? { contactId } : {}),
    },
  });
}

export async function pushEventDelete(prisma: Db, provider: CalendarProvider, conn: CalendarConn, id: string) {
  const row = await prisma.calendarEvent.findFirst({ where: { tenantId: conn.tenantId, userId: conn.userId, provider: conn.provider, calendarId: conn.calendarId, id } });
  if (!row) return false;
  await provider.deleteEvent(row.externalId);
  await prisma.calendarEvent.deleteMany({ where: { id: row.id } });
  return true;
}

/** Events attached to a record: a meeting shows on the contact and on the deal. */
export async function eventsForRecord(
  prisma: Db,
  opts: { tenantId: string; entity: 'deal' | 'contact' | 'account' | 'activity'; recordId: string; from?: Date; to?: Date; take?: number }
) {
  const field =
    opts.entity === 'deal' ? 'dealId' : opts.entity === 'contact' ? 'contactId' : opts.entity === 'account' ? 'accountId' : 'activityId';
  const where: Record<string, unknown> = { tenantId: opts.tenantId, [field]: opts.recordId };
  if (opts.from) where.startsAt = { gte: opts.from };
  if (opts.to) where.endsAt = { lte: opts.to };
  return prisma.calendarEvent.findMany({
    where,
    orderBy: { startsAt: 'asc' },
    take: Math.min(opts.take ?? 50, 200),
  });
}

export interface ConflictQuery {
  tenantId: string;
  startsAt: Date;
  endsAt: Date;
  attendeeEmails?: string[];
  userId?: string | null;
  excludeEventId?: string | null;
}

function overlaps(a: { startsAt: Date; endsAt: Date }, b: { startsAt: Date; endsAt: Date }) {
  return a.startsAt < b.endsAt && a.endsAt > b.startsAt;
}

function eventAttendeeEmails(evt: any): string[] {
  const list = Array.isArray(evt.attendees) ? evt.attendees : [];
  return list.map((a: any) => (typeof a === 'string' ? a : a?.email)?.toLowerCase()).filter(Boolean);
}

/**
 * Events that overlap the window for the same tenant. When attendeeEmails is
 * given, only events that share at least one attendee count as a conflict for
 * that person; otherwise the whole calendar is considered busy.
 */
export async function findConflicts(prisma: Db, query: ConflictQuery) {
  const where: Record<string, unknown> = {
    tenantId: query.tenantId,
    startsAt: { lt: query.endsAt },
    endsAt: { gt: query.startsAt },
  };
  if (query.userId) where.userId = query.userId;
  const rows = await prisma.calendarEvent.findMany({ where, orderBy: { startsAt: 'asc' } });
  const wanted = (query.attendeeEmails ?? []).map((e) => e.toLowerCase());
  return rows.filter((evt: any) => {
    if (query.excludeEventId && evt.id === query.excludeEventId) return false;
    if (!overlaps({ startsAt: new Date(evt.startsAt), endsAt: new Date(evt.endsAt) }, query)) return false;
    if (evt.status === 'CANCELLED') return false;
    if (!wanted.length) return true;
    const theirs = eventAttendeeEmails(evt);
    return theirs.some((e: string) => wanted.includes(e));
  });
}

export interface BusyBlock {
  startsAt: string;
  endsAt: string;
  subject: string;
  eventId: string;
}

/** Free/busy for a window: the busy blocks plus the free slots between them. */
export async function getAvailability(
  prisma: Db,
  opts: {
    tenantId: string;
    from: Date;
    to: Date;
    attendeeEmails?: string[];
    userId?: string | null;
    slotMinutes?: number;
    workingHours?: { startHour: number; endHour: number };
  }
) {
  const busyRows = await findConflicts(prisma, {
    tenantId: opts.tenantId,
    startsAt: opts.from,
    endsAt: opts.to,
    attendeeEmails: opts.attendeeEmails,
    userId: opts.userId,
  });
  const busy: BusyBlock[] = busyRows
    .map((evt: any) => ({
      startsAt: new Date(evt.startsAt).toISOString(),
      endsAt: new Date(evt.endsAt).toISOString(),
      subject: evt.subject,
      eventId: evt.id,
    }))
    .sort((a: BusyBlock, b: BusyBlock) => a.startsAt.localeCompare(b.startsAt));

  const slots = suggestSlots({
    busy,
    from: opts.from,
    to: opts.to,
    durationMinutes: opts.slotMinutes ?? 30,
    workingHours: opts.workingHours ?? { startHour: 9, endHour: 17 },
  });

  return { from: opts.from.toISOString(), to: opts.to.toISOString(), busy, free: slots };
}

/**
 * Free slots of `durationMinutes` inside the window, skipping weekends, outside
 * working hours, and anything that overlaps a busy block.
 */
export function suggestSlots(opts: {
  busy: Array<{ startsAt: string; endsAt: string }>;
  from: Date;
  to: Date;
  durationMinutes: number;
  granularityMinutes?: number;
  workingHours: { startHour: number; endHour: number };
  limit?: number;
}): Array<{ startsAt: string; endsAt: string }> {
  const granularity = opts.granularityMinutes ?? 30;
  const limit = opts.limit ?? 20;
  const out: Array<{ startsAt: string; endsAt: string }> = [];
  const busy = opts.busy
    .map((b: { startsAt: string; endsAt: string }) => ({ start: new Date(b.startsAt).getTime(), end: new Date(b.endsAt).getTime() }))
    .sort((a: { start: number }, b: { start: number }) => a.start - b.start);

  const cursor = new Date(opts.from);
  cursor.setUTCHours(0, 0, 0, 0);

  while (cursor.getTime() < opts.to.getTime() && out.length < limit) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const dayStart = new Date(cursor);
      dayStart.setUTCHours(opts.workingHours.startHour, 0, 0, 0);
      const dayEnd = new Date(cursor);
      dayEnd.setUTCHours(opts.workingHours.endHour, 0, 0, 0);
      for (let t = dayStart.getTime(); t + opts.durationMinutes * 60_000 <= dayEnd.getTime(); t += granularity * 60_000) {
        const slotStart = Math.max(t, opts.from.getTime());
        const slotEnd = slotStart + opts.durationMinutes * 60_000;
        if (slotEnd > opts.to.getTime()) break;
        const clash = busy.some((b) => slotStart < b.end && slotEnd > b.start);
        if (!clash) out.push({ startsAt: new Date(slotStart).toISOString(), endsAt: new Date(slotEnd).toISOString() });
        if (out.length >= limit) break;
      }
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}
