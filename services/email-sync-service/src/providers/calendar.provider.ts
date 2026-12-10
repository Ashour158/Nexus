/** Provider-agnostic calendar interface: real Google Calendar or the test stub. */
export interface ProviderAttendee {
  email: string;
  name?: string | null;
  responseStatus?: string | null;
}

export interface ProviderEvent {
  externalId: string;
  iCalUid: string | null;
  subject: string;
  description: string | null;
  location: string | null;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  status: string;
  organizer: string | null;
  attendees: ProviderAttendee[];
  updatedAt: Date | null;
}

export interface EventWriteInput {
  subject: string;
  description?: string | null;
  location?: string | null;
  startsAt: Date;
  endsAt: Date;
  allDay?: boolean;
  attendees?: ProviderAttendee[];
}

export interface CalendarProvider {
  readonly name: string;
  listEvents(opts: { from: Date; to: Date }): Promise<ProviderEvent[]>;
  getEvent(externalId: string): Promise<ProviderEvent | null>;
  createEvent(input: EventWriteInput): Promise<ProviderEvent>;
  updateEvent(externalId: string, patch: Partial<EventWriteInput>): Promise<ProviderEvent>;
  deleteEvent(externalId: string): Promise<void>;
}

/** In-memory calendar provider: CI needs no credentials. */
export class StubCalendarProvider implements CalendarProvider {
  readonly name = 'stub-calendar';
  readonly events = new Map<string, ProviderEvent>();
  readonly calls: Array<{ op: string; externalId?: string }> = [];
  private seq = 0;

  push(input: Partial<ProviderEvent> & { subject: string; startsAt: Date; endsAt: Date }): ProviderEvent {
    this.seq += 1;
    const externalId = input.externalId ?? `stub-evt-${this.seq}`;
    const evt: ProviderEvent = {
      externalId,
      iCalUid: input.iCalUid ?? `${externalId}@stub.local`,
      subject: input.subject,
      description: input.description ?? null,
      location: input.location ?? null,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      allDay: input.allDay ?? false,
      status: input.status ?? 'CONFIRMED',
      organizer: input.organizer ?? 'owner@example.com',
      attendees: input.attendees ?? [],
      updatedAt: input.updatedAt ?? new Date(),
    };
    this.events.set(externalId, evt);
    return evt;
  }

  async listEvents(opts: { from: Date; to: Date }): Promise<ProviderEvent[]> {
    return [...this.events.values()].filter((e) => e.startsAt < opts.to && e.endsAt > opts.from);
  }

  async getEvent(externalId: string): Promise<ProviderEvent | null> {
    return this.events.get(externalId) ?? null;
  }

  async createEvent(input: EventWriteInput): Promise<ProviderEvent> {
    this.calls.push({ op: 'create' });
    const created = this.push({
      subject: input.subject,
      description: input.description ?? null,
      location: input.location ?? null,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      allDay: input.allDay ?? false,
      attendees: input.attendees ?? [],
    });
    this.calls[this.calls.length - 1].externalId = created.externalId;
    return created;
  }

  async updateEvent(externalId: string, patch: Partial<EventWriteInput>): Promise<ProviderEvent> {
    this.calls.push({ op: 'update', externalId });
    const current = this.events.get(externalId);
    if (!current) throw new Error(`stub-calendar: no event ${externalId}`);
    const next: ProviderEvent = {
      ...current,
      ...('subject' in patch ? { subject: patch.subject! } : {}),
      ...('description' in patch ? { description: patch.description ?? null } : {}),
      ...('location' in patch ? { location: patch.location ?? null } : {}),
      ...('startsAt' in patch ? { startsAt: patch.startsAt! } : {}),
      ...('endsAt' in patch ? { endsAt: patch.endsAt! } : {}),
      ...('attendees' in patch ? { attendees: patch.attendees ?? [] } : {}),
      updatedAt: new Date(),
    };
    this.events.set(externalId, next);
    return next;
  }

  async deleteEvent(externalId: string): Promise<void> {
    this.calls.push({ op: 'delete', externalId });
    this.events.delete(externalId);
  }
}
