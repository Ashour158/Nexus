/**
 * Client for integration-service's calendar API. The Google/Microsoft calendar
 * OAuth + external-event creation lives in integration-service
 * (`routes/calendar.routes.ts` + `services/google-calendar.service.ts`).
 * Google and Microsoft share the same request contract.
 *
 * We forward the caller's user JWT so the external event is created under the
 * user's own OAuth connection and tenant, matching how the integration route
 * reads `request.user.{tenantId,sub}`.
 */
import { createHttpClient } from '@nexus/service-utils';

const BASE_URL = process.env.INTEGRATION_SERVICE_URL ?? 'http://localhost:3012';

const client = createHttpClient({
  baseURL: BASE_URL,
  maxRetries: 0,
  timeoutMs: 8_000,
});

export interface PushCalendarEventInput {
  activityId: string;
  summary: string;
  location?: string;
  videoLink?: string;
  attendees?: { email: string }[];
  reminderMinutes?: number;
  eventType: 'meeting';
  dealId?: string;
  start: string; // ISO datetime
  end: string; // ISO datetime
}

export interface PushCalendarEventResult {
  externalId: string;
  provider: 'google' | 'microsoft';
}

/**
 * Create/update the external calendar event for an activity via
 * integration-service. Returns the external event id + provider so the caller
 * can persist `externalCalendarEventId` on the Activity. Fail-soft: on any
 * transport error the caller decides how to surface it.
 */
export async function pushCalendarEvent(
  authorization: string | undefined,
  input: PushCalendarEventInput
): Promise<PushCalendarEventResult> {
  const headers: Record<string, string> = {};
  if (authorization) headers.Authorization = authorization;
  const res = await client.post<{
    success: boolean;
    data?: { externalId?: string; provider?: string };
  }>('/api/v1/integrations/calendar/events', input, headers);
  if (!res.success || !res.data?.externalId || (res.data.provider !== 'google' && res.data.provider !== 'microsoft')) {
    throw new Error('Calendar provider did not acknowledge the event');
  }
  return { externalId: res.data.externalId, provider: res.data.provider };
}
