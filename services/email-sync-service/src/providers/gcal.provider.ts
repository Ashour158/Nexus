import { google } from 'googleapis';
import { CalendarProvider, EventWriteInput, ProviderAttendee, ProviderEvent } from './calendar.provider.js';

function toEvent(e: any): ProviderEvent {
  const start = e.start?.dateTime ?? e.start?.date;
  const end = e.end?.dateTime ?? e.end?.date;
  return {
    externalId: e.id,
    iCalUid: e.iCalUid ?? null,
    subject: e.summary ?? '(no title)',
    description: e.description ?? null,
    location: e.location ?? null,
    startsAt: new Date(start),
    endsAt: new Date(end),
    allDay: Boolean(e.start?.date && !e.start?.dateTime),
    status: (e.status ?? 'confirmed').toUpperCase(),
    organizer: e.organizer?.email ?? null,
    attendees: (e.attendees ?? []).map((a: any) => ({ email: a.email, name: a.displayName ?? null, responseStatus: a.responseStatus ?? null })),
    updatedAt: e.updated ? new Date(e.updated) : null,
  };
}

function toBody(input: Partial<EventWriteInput>) {
  const body: Record<string, unknown> = {};
  if (input.subject !== undefined) body.summary = input.subject;
  if (input.description !== undefined) body.description = input.description;
  if (input.location !== undefined) body.location = input.location;
  if (input.startsAt) body.start = { dateTime: input.startsAt.toISOString() };
  if (input.endsAt) body.end = { dateTime: input.endsAt.toISOString() };
  if (input.attendees) body.attendees = input.attendees.map((a: ProviderAttendee) => ({ email: a.email, displayName: a.name ?? undefined }));
  return body;
}

/** Google Calendar implementation of the calendar provider interface. */
export class GoogleCalendarProvider implements CalendarProvider {
  readonly name = 'google';
  private cal: any;

  constructor(auth: any, private readonly calendarId = 'primary') {
    this.cal = google.calendar({ version: 'v3', auth });
  }

  async listEvents(opts: { from: Date; to: Date }): Promise<ProviderEvent[]> {
    const result: ProviderEvent[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.cal.events.list({
        calendarId: this.calendarId, timeMin: opts.from.toISOString(), timeMax: opts.to.toISOString(),
        singleEvents: true, showDeleted: true, maxResults: 250, pageToken,
      });
      result.push(...(res.data.items ?? []).map(toEvent));
      pageToken = res.data.nextPageToken;
    } while (pageToken);
    return result;
  }

  async getEvent(externalId: string): Promise<ProviderEvent | null> {
    try {
      const res = await this.cal.events.get({ calendarId: this.calendarId, eventId: externalId });
      return toEvent(res.data);
    } catch {
      return null;
    }
  }

  async createEvent(input: EventWriteInput): Promise<ProviderEvent> {
    const res = await this.cal.events.insert({ calendarId: this.calendarId, requestBody: toBody(input) });
    return toEvent(res.data);
  }

  async updateEvent(externalId: string, patch: Partial<EventWriteInput>): Promise<ProviderEvent> {
    const res = await this.cal.events.patch({ calendarId: this.calendarId, eventId: externalId, requestBody: toBody(patch) });
    return toEvent(res.data);
  }

  async deleteEvent(externalId: string): Promise<void> {
    await this.cal.events.delete({ calendarId: this.calendarId, eventId: externalId });
  }
}
