import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAILBOX_USER, TENANT, makeTestApp } from '../test/helpers.js';
import { resolveActivityIdByExternalEvent } from '../lib/crm-client.js';

const meetingStart = new Date('2026-12-15T10:00:00Z');

async function calendarCtx(options: Parameters<typeof makeTestApp>[0] = {}) {
  const ctx = await makeTestApp(options);
  await ctx.prisma.calendarConnection.create({
    data: { tenantId: TENANT, userId: MAILBOX_USER, provider: 'google', calendarId: 'primary', email: 'rep1@acme.test', syncEnabled: true },
  });
  return ctx;
}

/**
 * A meeting that comes back from the provider has to attach to the CRM Activity
 * that owns it, not only the other way round: "open the activity and see the
 * meeting" is the activity timeline the CRM is judged on.
 */
describe('calendar events link to their CRM activity', () => {
  // The provider lookback is relative to now. Anchor only Date to the week
  // exercised by these fixtures so network and teardown timers remain real.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('attaches a pulled provider event to the activity and reads it back from the activity', async () => {
    const ctx = await calendarCtx({
      resolveActivity: async (_tenantId, event) => (event.externalId === 'stub-evt-1' ? 'activity-5' : null),
    });
    const meeting = ctx.calendar.push({ subject: 'Renewal review', startsAt: meetingStart, endsAt: new Date('2026-12-15T11:00:00Z') });
    expect(meeting.externalId).toBe('stub-evt-1');

    const sync = await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().data.linkedToActivity).toBe(1);

    const [row] = await ctx.prisma.calendarEvent.findMany({ where: { tenantId: TENANT } });
    expect(row.activityId).toBe('activity-5');

    const fromActivity = (await ctx.app.inject({ method: 'GET', url: '/records/activity/activity-5/events', headers: ctx.auth })).json();
    expect(fromActivity).toHaveLength(1);
    expect(fromActivity[0].subject).toBe('Renewal review');
    expect(fromActivity[0].activityId).toBe('activity-5');

    // A different activity sees nothing.
    const otherActivity = (await ctx.app.inject({ method: 'GET', url: '/records/activity/activity-9/events', headers: ctx.auth })).json();
    expect(otherActivity).toHaveLength(0);

    await ctx.close();
  });

  it('backfills the link on a later sync when the activity was created after the event', async () => {
    let activityExists = false;
    const ctx = await calendarCtx({
      resolveActivity: async () => (activityExists ? 'activity-7' : null),
    });
    ctx.calendar.push({ subject: 'Discovery call', startsAt: meetingStart, endsAt: new Date('2026-12-15T11:00:00Z') });

    const first = await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(first.json().data.created).toBe(1);
    expect(first.json().data.linkedToActivity).toBe(0);
    let [row] = await ctx.prisma.calendarEvent.findMany({ where: { tenantId: TENANT } });
    expect(row.activityId).toBeNull();

    activityExists = true;
    const second = await ctx.app.inject({ method: 'POST', url: `/calendar/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(second.json().data.created).toBe(0);
    expect(second.json().data.linkedToActivity).toBe(1);

    [row] = await ctx.prisma.calendarEvent.findMany({ where: { tenantId: TENANT } });
    expect(row.activityId).toBe('activity-7');
    const rows = await ctx.prisma.calendarEvent.findMany({ where: { tenantId: TENANT } });
    expect(rows).toHaveLength(1);

    await ctx.close();
  });

  it('keeps the activity link when a local event is created for an activity', async () => {
    const ctx = await calendarCtx();
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/calendar/events',
      headers: ctx.auth,
      payload: {
        userId: MAILBOX_USER,
        subject: 'Kickoff',
        startsAt: '2026-12-18T09:00:00Z',
        endsAt: '2026-12-18T09:30:00Z',
        activityId: 'activity-11',
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().activityId).toBe('activity-11');
    const fromActivity = (await ctx.app.inject({ method: 'GET', url: '/records/activity/activity-11/events', headers: ctx.auth })).json();
    expect(fromActivity).toHaveLength(1);
    await ctx.close();
  });
});

describe('CRM activity resolver', () => {
  beforeEach(() => {
    // The resolver calls crm's internal surface through the shared helper, which
    // refuses to send an unauthenticated request.
    process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
    process.env.CRM_SERVICE_URL = 'http://crm.test';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.INTERNAL_SERVICE_TOKEN;
    delete process.env.CRM_SERVICE_URL;
  });

  it('matches the activity that stores the provider event id', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [
            { id: 'activity-1', externalCalendarEventId: 'some-other-event' },
            { id: 'activity-2', externalCalendarEventId: 'provider-evt-42' },
          ],
        }),
      } as any;
    });

    const activityId = await resolveActivityIdByExternalEvent('tenant-acme', { externalId: 'provider-evt-42', startsAt: meetingStart });
    expect(activityId).toBe('activity-2');
    expect(calls).toHaveLength(1);
    // The internal surface, not the end-user route: a service caller has no JWT.
    expect(calls[0]).toContain('/api/v1/internal/meetings/calendar');
    expect(calls[0]).toContain('start=2026-12-14T10');
    expect(calls[0]).toContain('end=2026-12-16T10');
  });

  it('returns null when no activity carries the event id', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ success: true, data: [{ id: 'activity-1', externalCalendarEventId: 'nope' }] }),
    }) as any);
    expect(await resolveActivityIdByExternalEvent('tenant-acme', { externalId: 'provider-evt-42', startsAt: meetingStart })).toBeNull();
  });

  it('throws when the CRM cannot be reached, instead of reporting no match', async () => {
    // "No activity carries this event" and "the CRM never answered" are
    // different facts. Reading the second as the first is how a sync pointed at
    // a dead CRM reports clean runs forever.
    vi.stubGlobal('fetch', async () => {
      throw new Error('CRM down');
    });
    await expect(
      resolveActivityIdByExternalEvent('tenant-acme', { externalId: 'provider-evt-42', startsAt: meetingStart })
    ).rejects.toThrow(/crm-service unreachable at http:\/\/crm\.test: CRM down/);
  });
});
