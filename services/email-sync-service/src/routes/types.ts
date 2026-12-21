import type { MailProvider } from '../providers/mail.provider.js';
import type { CalendarProvider } from '../providers/calendar.provider.js';
import type { RecordResolver } from '../services/mail-sync.service.js';
import type { EventPublisher } from '../services/comm-events.service.js';
import type { CalendarActivityResolver } from '../services/calendar.service.js';
import type { Db } from '../services/threading.service.js';

export interface MailConn {
  id?: string;
  createdAt?: Date;
  tenantId: string;
  userId: string;
  provider: string;
  email: string;
  deltaCursor?: string | null;
  lastSyncAt?: Date | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  tokenExpiry?: Date | null;
}

export interface CalendarConnRow {
  tenantId: string;
  userId: string;
  provider: string;
  calendarId: string;
  email?: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  tokenExpiry?: Date | null;
  lastSyncAt?: Date | null;
}

/** Everything the routes need, injected so tests can swap providers and the db. */
export interface ServiceDeps {
  prisma: Db;
  log: { info: (...a: any[]) => void; warn: (...a: any[]) => void; error: (...a: any[]) => void };
  mailProviderFor: (conn: MailConn) => MailProvider;
  calendarProviderFor: (conn: CalendarConnRow) => CalendarProvider;
  resolveRecord?: RecordResolver;
  /** Maps a pulled provider event back to the CRM Activity that owns it. */
  resolveActivity?: CalendarActivityResolver;
  /** Kafka producer for email events. Absent in tests that do not assert events. */
  producer?: EventPublisher | null;
}

export function tenantOf(req: any): string {
  const user = (req as any).user as { tenantId?: string } | undefined;
  const header = (req.headers?.['x-tenant-id'] as string | undefined) ?? null;
  const tenantId = user?.tenantId ?? header;
  if (!tenantId) {
    const err: any = new Error('Tenant could not be resolved from the verified token.');
    err.statusCode = 401;
    err.code = 'NO_TENANT';
    throw err;
  }
  return tenantId;
}

export function userOf(req: any): string | null {
  const user = (req as any).user as { sub?: string; userId?: string } | undefined;
  return user?.sub ?? user?.userId ?? null;
}

export function fail(reply: any, status: number, code: string, message: string) {
  return reply.code(status).send({ success: false, error: { code, message } });
}

/**
 * The mailbox a request acts on is the caller's own.
 *
 * `GET /inbox/:userId` and its siblings take the mailbox owner from the request, so any
 * authenticated user of the tenant could read a colleague's mailbox by changing one segment.
 * The verified token is the only identity this service trusts: an id in the path, the query or the
 * body that names someone else is refused, and a request with no verified principal is refused
 * rather than falling through to the tenant header.
 *
 * Returns the caller's own id, or null after answering 401/403 so the handler can `return reply`.
 */
export function selfOnly(req: any, reply: any, requested?: string | null): string | null {
  const me = userOf(req);
  if (!me) {
    fail(reply, 401, 'UNAUTHENTICATED', 'A verified user is required.');
    return null;
  }
  if (requested && requested !== me) {
    fail(reply, 403, 'FORBIDDEN', 'A mailbox is only readable by the user who owns it.');
    return null;
  }
  return me;
}
