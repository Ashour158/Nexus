// Regression: a sync whose CRM lookup cannot be made must say so, not store
// every message unlinked and report a clean run.
//
// The client returned null for every failure - refused, unreachable, timed out -
// and the sync read null as "no contact matched". In docker-compose the
// email-sync block set no CRM_SERVICE_URL at all, so the client called
// http://localhost:3001 inside its own container, where nothing listens: every
// synced message was stored with no contact, no deal and no account, the sync
// reported success, and the contact's activity timeline stayed empty.
//
// Unpatched failure text:
//   expected undefined to be 1        (resolveFailures did not exist)
//   expected [] to contain "127.0.0.1:<port>"   (nothing was logged)
import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createFakePrisma } from '../test/fake-prisma.js';
import { StubMailProvider } from '../providers/mail.provider.js';
import { syncMailbox } from '../services/mail-sync.service.js';
import { resolveContactByEmail } from '../lib/crm-client.js';

let server: http.Server | undefined;

/** A port that was open a moment ago and is now closed: connection refused. */
async function deadPort(): Promise<number> {
  server = http.createServer();
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  return port;
}

afterEach(() => {
  delete process.env.CRM_SERVICE_URL;
});

describe('mail sync with an unreachable CRM', () => {
  it('counts the failed lookups and logs where it was pointed', async () => {
    const port = await deadPort();
    process.env.CRM_SERVICE_URL = `http://127.0.0.1:${port}`;

    const mail = new StubMailProvider();
    mail.push({
      subject: 'Q1 renewal',
      from: 'Dana Reyes <dana@client.test>',
      to: 'rep1@acme.test',
      body: 'Can we talk about the renewal?',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });

    const prisma = createFakePrisma();
    await prisma.emailConnection.create({
      data: { tenantId: 'tenant-acme', userId: 'user-rep-1', provider: 'gmail', email: 'rep1@acme.test', accessToken: 'tok', syncEnabled: true },
    });

    const logged: string[] = [];
    const result = await syncMailbox(
      {
        prisma: prisma as never,
        provider: mail,
        log: {
          info: () => undefined,
          warn: () => undefined,
          error: (payload: unknown) => logged.push(JSON.stringify(payload)),
        },
        resolveRecord: async (tenantId, email) => {
          const resolved = await resolveContactByEmail(tenantId, email);
          return resolved ? { contactId: resolved.contactId, dealId: null, accountId: resolved.accountId ?? null } : null;
        },
      },
      { tenantId: 'tenant-acme', userId: 'user-rep-1', provider: 'stub', email: 'rep1@acme.test' }
    );

    // The message is still stored - the sync does not lose mail over this - but
    // the run says, in its result and in the log, that nothing was linked.
    expect(result.stored).toBe(1);
    expect(result.correlated).toBe(0);
    expect(
      result.resolveFailures,
      'the sync stored a message with no contact and reported no failure'
    ).toBe(1);

    const logText = logged.join('\n');
    expect(logText, 'the log must say which URL the sync could not reach').toContain(
      `127.0.0.1:${port}`
    );
    expect(logText).toContain('dana@client.test');
  });

  it('does not count a lookup that succeeded and found nothing', async () => {
    // A CRM that answers, with no matching contact, is not a failure: null from
    // the resolver still means "no match", and the count must stay at zero.
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { items: [], total: 0 } }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    process.env.CRM_SERVICE_URL = `http://127.0.0.1:${port}`;

    const mail = new StubMailProvider();
    mail.push({
      subject: 'Hello',
      from: 'someone@else.test',
      to: 'rep1@acme.test',
      body: 'hi',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });

    const prisma = createFakePrisma();
    await prisma.emailConnection.create({
      data: { tenantId: 'tenant-acme', userId: 'user-rep-1', provider: 'gmail', email: 'rep1@acme.test', accessToken: 'tok', syncEnabled: true },
    });

    const result = await syncMailbox(
      {
        prisma: prisma as never,
        provider: mail,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
        resolveRecord: async (tenantId, email) => {
          const resolved = await resolveContactByEmail(tenantId, email);
          return resolved ? { contactId: resolved.contactId, dealId: null, accountId: resolved.accountId ?? null } : null;
        },
      },
      { tenantId: 'tenant-acme', userId: 'user-rep-1', provider: 'stub', email: 'rep1@acme.test' }
    );

    expect(result.resolveFailures).toBe(0);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });
});
