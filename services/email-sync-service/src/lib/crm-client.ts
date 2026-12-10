import { callInternalService } from '@nexus/service-utils';

/**
 * CRM lookups for the sync, over crm-service's internal surface.
 *
 * The sync has no user, so it cannot call the end-user routes: they answer a
 * service caller with 401. It used to send the mesh secret as a Bearer to those
 * routes and read the 401 as "no contact matched", which is how the activity
 * timeline stayed empty while the sync reported success. These calls carry
 * `x-service-token` and the tenant, and a failure throws instead of returning
 * null: null now means the tenant has no contact at that address, which is a
 * real answer, not an error.
 */

const CRM_BASE = () => process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';

const TIMEOUT_MS = () => parseInt(process.env.CRM_HTTP_TIMEOUT_MS ?? '8000', 10);

async function getJson<T>(path: string, tenantId: string, query?: Record<string, string>): Promise<T> {
  return callInternalService<T>({
    service: 'crm-service',
    baseUrl: CRM_BASE(),
    path,
    method: 'GET',
    tenantId,
    query,
    timeoutMs: TIMEOUT_MS(),
  });
}

export interface ResolvedContact {
  contactId: string;
  accountId?: string | null;
}

/**
 * Resolve an email address to a CRM contact. Uses the existing
 * `GET /contacts?search=<email>` list endpoint (which matches on the email
 * column) and requires an exact, case-insensitive email match so a partial
 * search hit never mis-links a message. Fail-open: returns null on any error.
 */
export async function resolveContactByEmail(
  tenantId: string,
  email: string
): Promise<ResolvedContact | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  // Exact match on the normalised address, server side, through crm's blind
  // index. No free-text search: the sync only ever asks "is there a contact at
  // this address".
  const body = await getJson<{
    data?: { contactId?: string; displayName?: string; accountId?: string | null } | null;
  }>('/api/v1/internal/contacts/by-email', tenantId, { email: normalized });
  const match = body?.data;
  if (!match?.contactId) return null;
  return { contactId: match.contactId, accountId: match.accountId ?? null };
}

/**
 * Return the most relevant open deal id for a contact, if any, via
 * `GET /contacts/:id/deals`. Prefers an open/active deal, else the first.
 * Fail-open: returns null on any error.
 */
export async function resolvePrimaryDealForContact(
  tenantId: string,
  contactId: string
): Promise<string | null> {
  const body = await getJson<{ data?: Array<{ id?: string; status?: string; stage?: string | null }> }>(
    `/api/v1/internal/contacts/${encodeURIComponent(contactId)}/deals`,
    tenantId
  );
  const rows = body?.data ?? [];
  if (rows.length === 0) return null;
  const isOpen = (r: { status?: string; stage?: string | null }) => {
    const status = (r.status ?? '').toUpperCase();
    const stage = (r.stage ?? '').toUpperCase();
    return status !== 'WON' && status !== 'LOST' && stage !== 'CLOSED_WON' && stage !== 'CLOSED_LOST';
  };
  const open = rows.find((r) => typeof r.id === 'string' && isOpen(r));
  const chosen = open ?? rows.find((r) => typeof r.id === 'string');
  return chosen?.id ?? null;
}

/**
 * Find the CRM Activity that owns a provider calendar event.
 *
 * The CRM records the provider's event id on `Activity.externalCalendarEventId`
 * when a meeting is pushed out to the calendar (see crm-service meetings routes).
 * We read the unified calendar for a window around the event's start and match on
 * that id, so a pulled meeting attaches to the activity instead of only the other
 * way round. Fail-open: returns null on any error or when nothing matches.
 */
export async function resolveActivityIdByExternalEvent(
  tenantId: string,
  event: { externalId: string; iCalUid?: string | null; startsAt: Date }
): Promise<string | null> {
  const from = new Date(event.startsAt.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(event.startsAt.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const body = await getJson<{ data?: Array<{ id?: string; externalCalendarEventId?: string | null }> }>(
    '/api/v1/internal/meetings/calendar',
    tenantId,
    { start: from, end: to }
  );
  const rows = body?.data ?? [];
  if (rows.length === 0) return null;
  const wanted = [event.externalId, event.iCalUid ?? ''].filter(Boolean);
  const match = rows.find((r) => {
    const external = r.externalCalendarEventId ?? '';
    return external !== '' && wanted.includes(external) && typeof r.id === 'string';
  });
  return match?.id ?? null;
}
