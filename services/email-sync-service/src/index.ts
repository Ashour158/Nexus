import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { externalProvidersEnabled, createTenantScopedClient, runInTenantScope, startService } from '@nexus/service-utils';
import { google } from 'googleapis';
import { PrismaClient } from '../../../node_modules/.prisma/email-sync-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { NexusProducer } from '@nexus/kafka';
import { buildApp } from './app.js';
import { createFieldCrypto } from './lib/crypto.js';
import { resolveActivityIdByExternalEvent, resolveContactByEmail, resolvePrimaryDealForContact } from './lib/crm-client.js';
import { OutlookProvider } from './providers/outlook.provider.js';
import { GmailProvider } from './providers/gmail.provider.js';
import { GoogleCalendarProvider } from './providers/gcal.provider.js';
import { StubMailProvider } from './providers/mail.provider.js';
import { StubCalendarProvider } from './providers/calendar.provider.js';
import type { ServiceDeps } from './routes/types.js';
import { syncMailbox } from './services/mail-sync.service.js';
import { pullCalendar } from './services/calendar.service.js';

startTracing({ serviceName: 'email-sync-service' });
const port = parseInt(process.env.PORT ?? '3026', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({
        connectionLimit: 5,
        poolTimeout: 10,
        databaseUrl: process.env.EMAIL_SYNC_DATABASE_URL,
      }),
    },
  },
});

/**
 * The request path and every sync handler query through this client: each query runs in a
 * transaction that has already bound `app.current_tenant_id`, the setting the RLS policies read,
 * and it refuses to run with nothing bound (packages/service-utils/src/tenant-scope.ts).
 *
 * The plain client above stays for the two pollers' cross-tenant enumeration - "which connections
 * have sync enabled" cannot be asked with a tenant bound - and every sync that follows is wrapped
 * in that connection's tenant scope.
 */
const scopedPrisma = createTenantScopedClient(prisma);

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
  if (!externalProvidersEnabled()) throw new Error("Google providers are disabled.");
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
  prisma: scopedPrisma as any,
  log: { info: () => undefined, warn: () => undefined, error: () => undefined } as any,
  mailProviderFor: (conn) => {
    if (process.env.MAIL_PROVIDER === 'stub' || conn.provider === 'stub') return stubMail;
    if (conn.provider !== 'outlook') return new GmailProvider(buildOauth2Client(conn), conn.email);
    let previousToken = conn.refreshToken;
    return new OutlookProvider({
      ...conn, accessToken: decToken(conn.accessToken), refreshToken: decToken(conn.refreshToken),
    }, async tokens => {
      const refreshToken = fieldCrypto?.encrypt(tokens.refreshToken) ?? tokens.refreshToken;
      await scopedPrisma.emailConnection.update({
        where: { id: conn.id, userId: conn.userId, tenantId: conn.tenantId, provider: conn.provider, email: conn.email,
          createdAt: conn.createdAt, refreshToken: previousToken, syncEnabled: true },
        data: {
          accessToken: fieldCrypto?.encrypt(tokens.accessToken) ?? tokens.accessToken,
          refreshToken,
          tokenExpiry: tokens.tokenExpiry,
        },
      });
      previousToken = refreshToken;
    });
  },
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
  // The health probe runs on the raw client: it is called with no tenant bound, and the
  // scoped client refuses that by design. Routes and pollers keep the scoped one.
  healthPrisma: prisma as any,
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

if (mailPollMs > 0) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const conns = await prisma.emailConnection.findMany({ where: { syncEnabled: true }, take: 500 });
      for (const c of conns) {
        if (!c.tenantId) continue;
        await runInTenantScope({ tenantId: c.tenantId, userId: c.userId }, () =>
          syncMailbox(
            { prisma: scopedPrisma as any, provider: deps.mailProviderFor(c as any), log: app.log, resolveRecord: deps.resolveRecord, producer: deps.producer },
            c as any
          )
        ).catch((err: any) => app.log.warn({ err: err?.message, userId: c.userId }, 'poller: mail sync failed'));
      }
    } finally {
      running = false;
    }
  }, mailPollMs);
  timer.unref();
}

if (calPollMs > 0) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const conns = await prisma.calendarConnection.findMany({ where: { syncEnabled: true }, take: 500 });
      const from = new Date(Date.now() - 7 * 86_400_000);
      const to = new Date(Date.now() + 30 * 86_400_000);
      for (const c of conns) {
        if (!c.tenantId) continue;
        await runInTenantScope({ tenantId: c.tenantId, userId: c.userId }, () =>
          pullCalendar(scopedPrisma as any, deps.calendarProviderFor(c as any), c as any, { from, to }, deps.resolveRecord, deps.resolveActivity, app.log)
        ).catch((err: any) =>
          app.log.warn({ err: err?.message, userId: c.userId }, 'poller: calendar sync failed')
        );
      }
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
