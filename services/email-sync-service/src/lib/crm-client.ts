import { serviceAuthHeaders } from './http.js';

const CRM_BASE = () =>
  (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001/api/v1').replace(/\/$/, '');

const TIMEOUT_MS = () => parseInt(process.env.CRM_HTTP_TIMEOUT_MS ?? '8000', 10);

/**
 * A CRM lookup that could not be made. Distinct from "asked, and there is no
 * match": this one is the caller's problem to report, and it carries the URL so
 * the log says where the sync was pointed.
 */
export class CrmLookupError extends Error {
  readonly url: string;
  readonly status?: number;

  constructor(url: string, reason: string, status?: number) {
    super(`crm-service lookup failed at ${url}: ${reason}`);
    this.name = 'CrmLookupError';
    this.url = url;
    this.status = status;
  }
}

/**
 * GET a CRM path. Throws `CrmLookupError` when the call cannot be made or is
 * refused; resolves the parsed body otherwise.
 *
 * This used to return null for every failure, and every caller read null as
 * "no contact matched" - so a sync pointed at an unreachable crm stored every
 * message unlinked and reported success. A refusal is not an empty result.
 */
async function getJson<T>(path: string, tenantId: string): Promise<T> {
  const url = `${CRM_BASE()}${path}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS());
  try {
    const res = await fetch(url, {
      headers: serviceAuthHeaders(tenantId),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new CrmLookupError(url, `HTTP ${res.status}`, res.status);
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof CrmLookupError) throw err;
    throw new CrmLookupError(url, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(t);
  }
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
  const json = await getJson<{
    data?: { items?: Array<Record<string, unknown>>; data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  }>(`/contacts?search=${encodeURIComponent(normalized)}&limit=25`, tenantId);

  // The list endpoint wraps results as { data: { items, ... } }; tolerate a few shapes.
  const container = (json as { data?: unknown }).data ?? json;
  const rows: Array<Record<string, unknown>> = Array.isArray(container)
    ? (container as Array<Record<string, unknown>>)
    : ((container as { items?: unknown[]; data?: unknown[] }).items as Array<Record<string, unknown>>) ??
      ((container as { items?: unknown[]; data?: unknown[] }).data as Array<Record<string, unknown>>) ??
      [];

  const match = rows.find((r) => {
    const rowEmail = typeof r.email === 'string' ? r.email.trim().toLowerCase() : '';
    return rowEmail === normalized && typeof r.id === 'string';
  });
  if (!match) return null;
  return {
    contactId: match.id as string,
    accountId: (match.accountId as string | undefined) ?? null,
  };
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
  const json = await getJson<{
    data?: { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  }>(`/contacts/${encodeURIComponent(contactId)}/deals?limit=25`, tenantId);
  const container = (json as { data?: unknown }).data ?? json;
  const rows: Array<Record<string, unknown>> = Array.isArray(container)
    ? (container as Array<Record<string, unknown>>)
    : ((container as { items?: unknown[] }).items as Array<Record<string, unknown>>) ?? [];
  if (rows.length === 0) return null;
  const isOpen = (r: Record<string, unknown>) => {
    const s = typeof r.status === 'string' ? r.status.toUpperCase() : '';
    const stage = typeof r.stage === 'string' ? r.stage.toUpperCase() : '';
    return s !== 'WON' && s !== 'LOST' && stage !== 'CLOSED_WON' && stage !== 'CLOSED_LOST';
  };
  const open = rows.find((r) => typeof r.id === 'string' && isOpen(r));
  const chosen = open ?? rows.find((r) => typeof r.id === 'string');
  return chosen ? (chosen.id as string) : null;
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
  const json = await getJson<{
    data?: { events?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  }>(`/meetings/calendar?start=${encodeURIComponent(from)}&end=${encodeURIComponent(to)}`, tenantId);

  const container = (json as { data?: unknown }).data ?? json;
  const rows: Array<Record<string, unknown>> = Array.isArray(container)
    ? (container as Array<Record<string, unknown>>)
    : ((container as { events?: unknown[] }).events as Array<Record<string, unknown>>) ?? [];
  if (rows.length === 0) return null;

  const wanted = [event.externalId, event.iCalUid ?? ''].filter(Boolean);
  const match = rows.find((r) => {
    const external = typeof r.externalCalendarEventId === 'string' ? r.externalCalendarEventId : '';
    return external !== '' && wanted.includes(external) && typeof r.id === 'string';
  });
  return match ? (match.id as string) : null;
}
