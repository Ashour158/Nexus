import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAILBOX_USER, TENANT, makeTestApp } from '../test/helpers.js';

const prospect = 'dana@client.test';

async function calendarCtx() {
  const ctx = await makeTestApp({
    resolveRecord: async (_tenantId, email) =>
      email === prospect ? { contactId: 'contact-7', dealId: 'deal-7', accountId: 'account-7' } : null,
  });
  await ctx.prisma.calendarConnection.create({
    data: { tenantId: TENANT, userId: MAILBOX_USER, provider: 'google', calendarId: 'primary', email: 'rep1@acme.test', syncEnabled: true },
  });
  return ctx;
}

/**
 * End to end over the calendar provider interface: an event is pushed into the
 * provider, pulled through the sync path, and read back out through the API —
 * including on the contact and the deal it belongs to.
 */
describe('calendar two-way sync', () => {
  // The provider lookback is relative to now. Anchor only Date to the week
  // exercised by these fixtures so network and teardown timers remain real.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('preserves a cancelled occurrence and ignores its delayed earlier revision', async () => {
    const ctx = await calendarCtx();
    try {
      const sync = () => ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
      const data = { iCalUid: 'recurring-series', subject: 'Demo', startsAt: new Date(), endsAt: new Date(Date.now() + 60000) };
      const occurrence = ctx.calendar.push(data);
      ctx.calendar.push({ ...data, startsAt: new Date(Date.now() + 86400000), endsAt: new Date(Date.now() + 86500000) });
      expect((await sync()).statusCode).toBe(200);
      ctx.calendar.push({ ...occurrence, subject: '', status: 'CANCELLED', updatedAt: new Date(Date.now() + 30000) });
      expect((await sync()).statusCode).toBe(200);
      ctx.calendar.push(occurrence);
      expect((await sync()).statusCode).toBe(200);
      const stored = await ctx.prisma.calendarEvent.findMany({ where: { tenantId: TENANT } });
      expect(stored.map((e: any) => e.status).sort()).toEqual(['CANCELLED','CONFIRMED']);
      expect(stored.every((e: any) => e.subject === 'Demo')).toBe(true);
    } finally { await ctx.close(); }
  });

  it('pulls provider events and attaches them to the contact and the deal', async () => {
    const ctx = await calendarCtx();
    const renewal = ctx.calendar.push({
      subject: 'Renewal review',
      startsAt: new Date('2026-12-15T10:00:00Z'),
      endsAt: new Date('2026-12-15T11:00:00Z'),
      attendees: [{ email: prospect, name: 'Dana Reyes' }],
      location: 'Zoom',
    });
    ctx.calendar.push({
      subject: 'Internal standup',
      startsAt: new Date('2026-12-16T09:00:00Z'),
      endsAt: new Date('2026-12-16T09:30:00Z'),
      attendees: [{ email: 'rep2@acme.test' }],
    });

    const sync = await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().data.created).toBe(2);
    expect(sync.json().data.attached).toBe(1);

    // Read back through the API.
    const events = (
      await ctx.app.inject({ method: 'GET', url: '/calendar/events?from=2026-12-14T00:00:00Z&to=2026-12-20T00:00:00Z', headers: ctx.auth })
    ).json();
    expect(events).toHaveLength(2);
    const stored = events.find((e: any) => e.externalId === renewal.externalId);
    expect(stored.subject).toBe('Renewal review');
    expect(stored.contactId).toBe('contact-7');
    expect(stored.dealId).toBe('deal-7');

    // A meeting shows on the contact and on the deal.
    const onContact = (await ctx.app.inject({ method: 'GET', url: '/records/contact/contact-7/events', headers: ctx.auth })).json();
    expect(onContact).toHaveLength(1);
    expect(onContact[0].subject).toBe('Renewal review');

    const onDeal = (await ctx.app.inject({ method: 'GET', url: '/records/deal/deal-7/events', headers: ctx.auth })).json();
    expect(onDeal).toHaveLength(1);
    expect(onDeal[0].externalId).toBe(renewal.externalId);

    // Re-pulling the same window updates instead of duplicating.
    const again = await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(again.json().data.created).toBe(0);
    expect(again.json().data.updated).toBe(2);
    const rows = await ctx.prisma.calendarEvent.findMany({ where: { tenantId: TENANT } });
    expect(rows).toHaveLength(2);

    await ctx.close();
  });

  it('pushes a locally created event to the provider and keeps both sides in step', async () => {
    const ctx = await calendarCtx();

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/calendar/events',
      headers: ctx.auth,
      payload: {
        userId: MAILBOX_USER,
        subject: 'Discovery call',
        startsAt: '2026-12-17T13:00:00Z',
        endsAt: '2026-12-17T13:30:00Z',
        attendees: [{ email: prospect }],
        dealId: 'deal-7',
        contactId: 'contact-7',
      },
    });
    expect(created.statusCode).toBe(201);
    const row = created.json();
    expect(row.source).toBe('local');
    expect(ctx.calendar.calls.some((c) => c.op === 'create')).toBe(true);
    expect([...ctx.calendar.events.values()].map((e) => e.subject)).toContain('Discovery call');

    // Provider → CRM: an edit made in the provider comes back on the next pull.
    await ctx.calendar.updateEvent(row.externalId, { subject: 'Discovery call (moved)' });
    const pull = await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(pull.json().data.updated).toBe(1);
    const afterPull = (await ctx.app.inject({ method: 'GET', url: '/records/deal/deal-7/events', headers: ctx.auth })).json();
    expect(afterPull[0].subject).toBe('Discovery call (moved)');

    // CRM → provider: an edit made here goes out.
    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/calendar/events/${row.id}`,
      headers: ctx.auth,
      payload: { subject: 'Discovery call (final)', startsAt: '2026-12-17T14:00:00Z', endsAt: '2026-12-17T14:30:00Z' },
    });
    expect(patched.statusCode).toBe(200);
    const providerEvent = ctx.calendar.events.get(row.externalId)!;
    expect(providerEvent.subject).toBe('Discovery call (final)');
    expect(providerEvent.startsAt.toISOString()).toBe('2026-12-17T14:00:00.000Z');

    // Delete removes it on both sides.
    const deleted = await ctx.app.inject({ method: 'DELETE', url: `/calendar/events/${row.id}`, headers: ctx.auth });
    expect(deleted.statusCode).toBe(200);
    expect(ctx.calendar.events.has(row.externalId)).toBe(false);
    expect(await ctx.prisma.calendarEvent.findMany({ where: { id: row.id } })).toHaveLength(0);

    await ctx.close();
  });

  it('blocks a double booking and reports the conflict, unless it is forced', async () => {
    const ctx = await calendarCtx();
    ctx.calendar.push({
      subject: 'Renewal review',
      startsAt: new Date('2026-12-15T10:00:00Z'),
      endsAt: new Date('2026-12-15T11:00:00Z'),
      attendees: [{ email: prospect }],
    });
    await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const check = await ctx.app.inject({
      method: 'POST',
      url: '/calendar/conflicts',
      headers: ctx.auth,
      payload: { startsAt: '2026-12-15T10:30:00Z', endsAt: '2026-12-15T11:30:00Z', attendeeEmails: [prospect] },
    });
    expect(check.json().hasConflict).toBe(true);
    expect(check.json().conflicts[0].subject).toBe('Renewal review');

    const clash = await ctx.app.inject({
      method: 'POST',
      url: '/calendar/events',
      headers: ctx.auth,
      payload: {
        userId: MAILBOX_USER,
        subject: 'Overlapping call',
        startsAt: '2026-12-15T10:30:00Z',
        endsAt: '2026-12-15T11:30:00Z',
        attendees: [{ email: prospect }],
      },
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe('CALENDAR_CONFLICT');
    expect(clash.json().error.conflicts).toHaveLength(1);

    const forced = await ctx.app.inject({
      method: 'POST',
      url: '/calendar/events',
      headers: ctx.auth,
      payload: {
        userId: MAILBOX_USER,
        subject: 'Overlapping call',
        startsAt: '2026-12-15T10:30:00Z',
        endsAt: '2026-12-15T11:30:00Z',
        attendees: [{ email: prospect }],
        force: true,
      },
    });
    expect(forced.statusCode).toBe(201);

    await ctx.close();
  });

  it('reports free/busy and only offers slots that do not collide', async () => {
    const ctx = await calendarCtx();
    ctx.calendar.push({
      subject: 'Renewal review',
      startsAt: new Date('2026-12-15T10:00:00Z'),
      endsAt: new Date('2026-12-15T11:00:00Z'),
      attendees: [{ email: prospect }],
    });
    await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const availability = (
      await ctx.app.inject({
        method: 'GET',
        url: `/calendar/availability?from=2026-12-15T00:00:00Z&to=2026-12-16T00:00:00Z&attendees=${prospect}&slotMinutes=30`,
        headers: ctx.auth,
      })
    ).json();

    expect(availability.busy).toHaveLength(1);
    expect(availability.busy[0].subject).toBe('Renewal review');
    expect(availability.free.length).toBeGreaterThan(0);

    const busyStart = new Date(availability.busy[0].startsAt).getTime();
    const busyEnd = new Date(availability.busy[0].endsAt).getTime();
    for (const slot of availability.free) {
      const start = new Date(slot.startsAt).getTime();
      const end = new Date(slot.endsAt).getTime();
      expect(start < busyEnd && end > busyStart).toBe(false);
      expect(end - start).toBe(30 * 60_000);
    }

    await ctx.close();
  });
});
