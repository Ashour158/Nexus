import type { MailProvider } from '../providers/mail.provider.js';
import type { CalendarProvider } from '../providers/calendar.provider.js';
import type { RecordResolver } from '../services/mail-sync.service.js';
import type { EventPublisher } from '../services/comm-events.service.js';
import type { CalendarActivityResolver } from '../services/calendar.service.js';
import type { Db } from '../services/threading.service.js';

export interface MailConn {
  tenantId: string;
  userId: string;
  provider: string;
  email: string;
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
