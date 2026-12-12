import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { startService } from '@nexus/service-utils';
import { google } from 'googleapis';
import { getPrisma } from './prisma.js';
import { createEmailSyncSweeper } from './lib/tenant-sweep.js';
import { runMailSyncPass, runCalendarSyncPass } from './lib/sync-passes.js';
import { NexusProducer } from '@nexus/kafka';
import { buildApp } from './app.js';
import { createFieldCrypto } from './lib/crypto.js';
import { resolveActivityIdByExternalEvent, resolveContactByEmail, resolvePrimaryDealForContact } from './lib/crm-client.js';
import { GmailProvider } from './providers/gmail.provider.js';
import { GoogleCalendarProvider } from './providers/gcal.provider.js';
import { StubMailProvider } from './providers/mail.provider.js';
import { StubCalendarProvider } from './providers/calendar.provider.js';
import type { ServiceDeps } from './routes/types.js';

startTracing({ serviceName: 'email-sync-service' });
const port = parseInt(process.env.PORT ?? '3026', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const prisma = getPrisma();
// Both pollers ask a cross-tenant question ("which mailboxes are enabled"), so they
// read the connection list as nexus_sweeper and sync each mailbox inside its own
// tenant. Without a sweeper the pollers do not start: a sync that runs and finds
// nothing looks exactly like a fleet with nothing to sync.
const sweep = await createEmailSyncSweeper(({ info: (...a: any[]) => console.log('[sweeper]', ...a.slice(1)), warn: console.warn, error: console.error }) as any).catch((err) => {
  console.error('email-sync: cross-tenant sweeper unavailable (SWEEPER_DATABASE_URL or its grants); pollers will NOT start', err);
  return null;
});

/* ── OAuth token encryption ──────────────────────────────────────────────────
 * Encrypt Gmail/Calendar tokens at rest (AES-256-GCM), reusing the platform
 * master key. Gated: with no valid key, tokens are stored as-is and reads pass
 * through, so the service still boots and old rows keep working.
 */
const encKey = process.env.INTEGRATION_ENCRYPTION_KEY ?? process.env.INTEGRATION_SECRET_KEY;
let fieldCrypto: ReturnType<typeof createFieldCrypto> | null = null;
if (encKey && encKey.length >= 32) {
  try {
    fieldCrypto = createFieldCrypto(encKey);
  } catch {
    fieldCrypto = null;
  }
}

function decToken(v: string | null | undefined): string | null | undefined {
  if (!v || !fieldCrypto) return v;
  try {
    return fieldCrypto.decrypt(v);
  } catch {
    return v;
  }
}

function buildOauth2Client(conn: { accessToken?: string | null; refreshToken?: string | null; tokenExpiry?: Date | null }) {
  const client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
  client.setCredentials({
    access_token: decToken(conn.accessToken) ?? undefined,
    refresh_token: conn.refreshToken ? decToken(conn.refreshToken) ?? undefined : undefined,
    expiry_date: conn.tokenExpiry?.getTime() ?? undefined,
  });
  return client;
}

const producer = new NexusProducer('email-sync-service');
await producer.connect().catch(() => undefined);

// `MAIL_PROVIDER=stub` / `CALENDAR_PROVIDER=stub` run the whole service with no
// Google credentials, which is how CI and local demos work.
const stubMail = new StubMailProvider();
const stubCalendar = new StubCalendarProvider();

const deps: ServiceDeps = {
  prisma: prisma as any,
  log: { info: () => undefined, warn: () => undefined, error: () => undefined } as any,
  mailProviderFor: (conn) =>
    process.env.MAIL_PROVIDER === 'stub' || conn.provider === 'stub'
      ? stubMail
      : new GmailProvider(buildOauth2Client(conn), conn.email),
  calendarProviderFor: (conn) =>
    process.env.CALENDAR_PROVIDER === 'stub' || conn.provider === 'stub'
      ? stubCalendar
      : new GoogleCalendarProvider(buildOauth2Client(conn), conn.calendarId),
  resolveRecord: async (tenantId, email) => {
    const resolved = await resolveContactByEmail(tenantId, email).catch(() => null);
    if (!resolved) return null;
    const dealId = await resolvePrimaryDealForContact(tenantId, resolved.contactId).catch(() => null);
    return { contactId: resolved.contactId, dealId, accountId: resolved.accountId ?? null };
  },
  resolveActivity: (tenantId, event) => resolveActivityIdByExternalEvent(tenantId, event),
  producer,
};

const app = await buildApp({
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
  deps,
  enc: fieldCrypto ? { encrypt: (v: string) => fieldCrypto!.encrypt(v) } : undefined,
});
deps.log = app.log as any;

/* ── Background pollers ────────────────────────────────────────────────────────
 * Optional: mail sync and calendar pull on an interval so inbound replies and
 * meetings arrive without a manual call. Disabled unless the env vars are set.
 * Both are reentrancy-guarded and unref'd so they never block shutdown.
 */
const mailPollMs = parseInt(process.env.EMAIL_SYNC_POLL_INTERVAL_MS ?? '0', 10);
const calPollMs = parseInt(process.env.CALENDAR_SYNC_POLL_INTERVAL_MS ?? '0', 10);

if (mailPollMs > 0 && sweep) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const synced = await runMailSyncPass(prisma, sweep as any, deps, app.log as any);
      if (synced > 0) app.log.info({ synced }, 'poller: mailboxes synced');
    } finally {
      running = false;
    }
  }, mailPollMs);
  timer.unref();
}

if (calPollMs > 0 && sweep) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const synced = await runCalendarSyncPass(prisma, sweep as any, deps, app.log as any);
      if (synced > 0) app.log.info({ synced }, 'poller: calendars synced');
    } finally {
      running = false;
    }
  }, calPollMs);
  timer.unref();
}

app.addHook('onClose', async () => {
  try {
    await producer.disconnect();
  } catch {
    /* ignore */
  }
  await prisma.$disconnect();
});

await startService(app, port, async () => {});
