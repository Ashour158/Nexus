import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { StubMailProvider } from '../providers/mail.provider.js';
import { StubCalendarProvider } from '../providers/calendar.provider.js';
import type { ServiceDeps } from '../routes/types.js';
import { FakePrisma, createFakePrisma } from './fake-prisma.js';
import { FakeProducer } from './fake-producer.js';

export const TEST_JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
export const TENANT = 'tenant-acme';
export const MAILBOX_USER = 'user-rep-1';
export const OTHER_USER = 'user-rep-2';
export const MAILBOX = 'rep1@acme.test';

export interface TestContext {
  app: FastifyInstance;
  prisma: FakePrisma;
  mail: StubMailProvider;
  calendar: StubCalendarProvider;
  producer: FakeProducer;
  auth: Record<string, string>;
  authFor: (userId: string, tenantId?: string) => Record<string, string>;
  close: () => Promise<void>;
}

/**
 * Build the service app on stub providers and an in-memory database, and sign a
 * tenant token the way the platform gateway would.
 */
export async function makeTestApp(
  options: {
    resolveRecord?: ServiceDeps['resolveRecord'];
    resolveActivity?: ServiceDeps['resolveActivity'];
    mail?: StubMailProvider;
    calendar?: StubCalendarProvider;
    withConnection?: boolean;
  } = {}
): Promise<TestContext> {
  process.env.NEXUS_ROUTE_AUTHZ = 'off';
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  const prisma = createFakePrisma();
  const mail = options.mail ?? new StubMailProvider();
  const calendar = options.calendar ?? new StubCalendarProvider();
  const producer = new FakeProducer();

  if (options.withConnection !== false) {
    await prisma.emailConnection.create({
      data: { tenantId: TENANT, userId: MAILBOX_USER, provider: 'gmail', email: MAILBOX, accessToken: 'tok', syncEnabled: true },
    });
  }

  const deps: ServiceDeps = {
    prisma: prisma as any,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    mailProviderFor: () => mail,
    calendarProviderFor: () => calendar,
    resolveRecord: options.resolveRecord,
    resolveActivity: options.resolveActivity,
    producer,
  };

  const app = await buildApp({
    port: 0,
    jwtSecret: TEST_JWT_SECRET,
    corsOrigins: ['*'],
    deps,
    healthPrisma: prisma as any,
    withGraphQL: false,
  });
  await app.ready();

  const authFor = (userId: string, tenantId = TENANT) => ({
    authorization: `Bearer ${(app as any).jwt.sign({ sub: userId, userId, tenantId, roles: ['sales_rep'] })}`,
    'x-tenant-id': tenantId,
  });

  return {
    app,
    prisma,
    mail,
    calendar,
    producer,
    auth: authFor(MAILBOX_USER),
    authFor,
    close: async () => {
      await app.close();
    },
  };
}
