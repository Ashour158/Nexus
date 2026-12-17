import { expect, it, vi } from 'vitest';
import { createGoogleCalendarService } from '../services/google-calendar.service.js';
import { buildGraphEvent } from '../services/microsoft-calendar.service.js';

it('keeps private CRM data off the attendee invite and requests a native reminder', () => {
  const payload = buildGraphEvent({ activityId: 'private-crm-key', summary: 'Review', description: 'Welcome',
    start: '2027-01-01T23:45:00Z', end: '2027-01-02T00:15:00Z', reminderMinutes: 60 });
  expect(JSON.stringify(payload)).not.toContain('private-crm-key');
  expect(payload).toMatchObject({ body: { content: 'Welcome' }, isReminderOn: true, reminderMinutesBeforeStart: 60 });
});

const get = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', () => ({ createHttpClient: () => ({ get }) }));

it('retains the meeting times across a date boundary, separately from the refresh time', async () => {
  const db = { oAuthConnection: { findFirst: () => ({ accessToken: 'token' }) }, syncedCalendarEvent: { upsert: vi.fn() } };
  const start = '2027-01-08T23:45:00Z', end = '2027-01-09T00:15:00Z';
  get.mockResolvedValue({ items: [{ id: 'calendar-1', summary: 'Review', start: { dateTime: start }, end: { dateTime: end },
    extendedProperties: { private: { activityId: 'crm-identifier' } } }] });
  await createGoogleCalendarService(db as never, { decrypt: String } as never).syncGoogleCalendar('tenant','rep');
  expect(db.syncedCalendarEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({
    update: expect.objectContaining({ startAt: new Date(start), endAt: new Date(end), userId: 'rep' }),
    create: expect.objectContaining({ activityId: 'crm-identifier', summary: 'Review' }),
  }));
});
