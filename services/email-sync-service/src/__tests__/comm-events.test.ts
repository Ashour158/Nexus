import { describe, expect, it } from 'vitest';
import { MAILBOX, MAILBOX_USER, makeTestApp } from '../test/helpers.js';
import { meetingActivityIdFromParent, publishEmailStored } from '../services/comm-events.service.js';
import { FakeProducer } from '../test/fake-producer.js';

const prospect = 'dana@client.test';

/**
 * The email events on nexus.comms.emails are what the CRM engagement timeline,
 * cadence-service (exit on reply) and campaign-service read. These tests pin the
 * payload shape the service published before the file split, and prove the
 * events still fire from the new sync and send paths.
 */
describe('email events on nexus.comms.emails', () => {
  it('publishes email.received for a synced inbound message with its record links', async () => {
    const ctx = await makeTestApp({
      resolveRecord: async (_t, email) =>
        email === prospect ? { contactId: 'contact-1', dealId: 'deal-1', accountId: 'account-1' } : null,
    });
    ctx.mail.push({
      subject: 'Q1 renewal',
      from: `Dana Reyes <${prospect}>`,
      to: MAILBOX,
      body: 'Can we talk about the renewal?',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });

    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });

    // The links are persisted on the message, not only on the event.
    const [stored] = await ctx.prisma.emailMessage.findMany({ where: { tenantId: 'tenant-acme' } });
    expect(stored.contactId).toBe('contact-1');
    expect(stored.dealId).toBe('deal-1');
    expect(stored.accountId).toBe('account-1');

    const received = ctx.producer.byType('email.received');
    expect(received).toHaveLength(1);
    expect(received[0].topic).toBe('nexus.comms.emails');
    expect(received[0].tenantId).toBe('tenant-acme');
    expect(received[0].payload).toMatchObject({
      messageId: stored.id,
      threadId: stored.threadId,
      direction: 'INBOUND',
      subject: 'Q1 renewal',
      from: `Dana Reyes <${prospect}>`,
      to: MAILBOX,
      contactId: 'contact-1',
      dealId: 'deal-1',
      accountId: 'account-1',
      isReply: false,
      occurredAt: '2026-12-01T09:00:00.000Z',
    });
    expect(ctx.producer.byType('email.sent')).toHaveLength(0);
    expect(ctx.producer.byType('email.replied')).toHaveLength(0);

    await ctx.close();
  });

  it('publishes email.replied when an inbound message answers the thread', async () => {
    const ctx = await makeTestApp({
      resolveRecord: async (_t, email) => (email === prospect ? { contactId: 'contact-1', dealId: 'deal-1', accountId: null } : null),
    });
    const root = ctx.mail.push({
      subject: 'Q1 renewal',
      from: prospect,
      to: MAILBOX,
      body: 'Question',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });
    ctx.producer.events.length = 0;

    ctx.mail.push({
      subject: 'Re: Q1 renewal',
      from: prospect,
      to: MAILBOX,
      body: 'Following up on this',
      inReplyTo: root.rfcMessageId,
      references: `<${root.rfcMessageId}>`,
      sentAt: new Date(Date.now() + 60_000),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const received = ctx.producer.byType('email.received');
    expect(received).toHaveLength(1);
    expect(received[0].payload.isReply).toBe(true);

    const replied = ctx.producer.byType('email.replied');
    expect(replied).toHaveLength(1);
    expect(replied[0].topic).toBe('nexus.comms.emails');
    expect(replied[0].payload).toMatchObject({
      threadId: root.providerThreadId,
      contactId: 'contact-1',
      dealId: 'deal-1',
    });
    expect(typeof replied[0].payload.messageId).toBe('string');

    await ctx.close();
  });

  it('publishes email.sent for a message sent from the app', async () => {
    const ctx = await makeTestApp({
      resolveRecord: async (_t, email) => (email === prospect ? { contactId: 'contact-1', dealId: 'deal-1', accountId: null } : null),
    });
    const root = ctx.mail.push({
      subject: 'Q1 renewal',
      from: prospect,
      to: MAILBOX,
      body: 'Question',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });
    const inbox = (await ctx.app.inject({ method: 'GET', url: `/inbox/${MAILBOX_USER}`, headers: ctx.auth })).json();
    ctx.producer.events.length = 0;

    const sent = await ctx.app.inject({
      method: 'POST',
      url: '/messages/send',
      headers: ctx.auth,
      payload: { userId: MAILBOX_USER, threadId: inbox[0].threadId, to: prospect, subject: 'Re: Q1 renewal', body: 'Thursday works.' },
    });
    expect(sent.statusCode).toBe(200);

    const outbound = ctx.producer.byType('email.sent');
    expect(outbound).toHaveLength(1);
    expect(outbound[0].payload).toMatchObject({
      direction: 'OUTBOUND',
      subject: 'Re: Q1 renewal',
      from: MAILBOX,
      to: prospect,
      threadId: root.providerThreadId,
      contactId: 'contact-1',
      dealId: 'deal-1',
      isReply: true,
    });
    // An outbound message is never a reply signal for cadences.
    expect(ctx.producer.byType('email.replied')).toHaveLength(0);

    await ctx.close();
  });

  it('reports isReply for a reply whose parent we never stored, without a reply signal', async () => {
    const ctx = await makeTestApp({
      resolveRecord: async () => ({ contactId: 'contact-1', dealId: null, accountId: null }),
    });
    ctx.mail.push({
      subject: 'Re: something old',
      from: prospect,
      to: MAILBOX,
      body: 'Answering a message from before the sync window',
      inReplyTo: 'never-stored@elsewhere.test',
      references: '<never-stored@elsewhere.test>',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const received = ctx.producer.byType('email.received');
    expect(received).toHaveLength(1);
    expect(received[0].payload.isReply).toBe(true);
    // Nothing was threaded onto it, so cadences are not told to exit.
    expect(ctx.producer.byType('email.replied')).toHaveLength(0);

    await ctx.close();
  });

  it('stays quiet for a message it cannot attach to anything', async () => {
    const ctx = await makeTestApp(); // no record resolver: nothing links
    ctx.mail.push({
      subject: 'Cold outreach',
      from: 'stranger@unknown.test',
      to: MAILBOX,
      body: 'Hello',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(ctx.producer.events).toHaveLength(0);
    await ctx.close();
  });

  it('attributes a reply to a comm-service meeting activity', async () => {
    const ctx = await makeTestApp({
      resolveRecord: async (_t, email) => (email === prospect ? { contactId: 'contact-1', dealId: null, accountId: null } : null),
    });
    expect(meetingActivityIdFromParent('meeting-act-99@nexuscrm')).toBe('act-99');
    expect(meetingActivityIdFromParent('random@x')).toBeNull();

    ctx.mail.push({
      subject: 'Re: Meeting confirmed',
      from: prospect,
      to: MAILBOX,
      body: 'Confirmed',
      inReplyTo: 'meeting-act-99@nexuscrm',
      references: '<meeting-act-99@nexuscrm>',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const received = ctx.producer.byType('email.received');
    expect(received[0].payload.meetingActivityId).toBe('act-99');
    const replied = ctx.producer.byType('email.replied');
    expect(replied).toHaveLength(1);
    expect(replied[0].payload.meetingActivityId).toBe('act-99');

    await ctx.close();
  });

  it('publishes nothing when the producer is not connected, and never throws', async () => {
    const producer = new FakeProducer();
    producer.connected = false;
    const result = await publishEmailStored(producer, undefined, {
      tenantId: 'tenant-acme',
      messageId: 'm1',
      threadId: 't1',
      isInbound: true,
      subject: 'x',
      from: 'a@b.test',
      to: 'c@d.test',
      contactId: 'contact-1',
      correlated: true,
      occurredAt: new Date(),
    });
    expect(result.published).toEqual([]);
    expect(producer.events).toHaveLength(0);

    // A failing publisher must not break ingestion.
    const failing: any = { isConnected: () => true, publish: async () => { throw new Error('broker down'); } };
    const afterFailure = await publishEmailStored(failing, { warn: () => undefined }, {
      tenantId: 'tenant-acme',
      messageId: 'm2',
      threadId: 't2',
      isInbound: true,
      subject: 'x',
      from: 'a@b.test',
      to: 'c@d.test',
      contactId: 'contact-1',
      correlated: true,
      occurredAt: new Date(),
    });
    expect(afterFailure.published).toEqual([]);
  });
});

it('correlates the direct cadence parent without a CRM contact and ignores automatic responses', async () => {
  const ctx = await makeTestApp();
  try {
    const cadenceExecutionId = 'c000000000000000000000001';
    const input = { from: prospect, to: MAILBOX, inReplyTo: 'comm-cadence-' + cadenceExecutionId + '@example.test' };
    ctx.mail.push({ ...input, subject: 'Out of office' });
    ctx.mail.push({ ...input, subject: 'Away', automatic: true });
    ctx.mail.push({ ...input, subject: 'Re: quote' });
    for (let i = 0; i < 2; i++) await ctx.app.inject({ method: 'POST', url: '/sync/' + MAILBOX_USER, headers: ctx.auth });
    expect(ctx.producer.byType('email.replied')).toHaveLength(1);
    expect(ctx.producer.byType('email.replied')[0].payload).toMatchObject({
      cadenceExecutionId, isReply: true, sender: prospect, automatic: false, direction: 'INBOUND',
    });
  } finally { await ctx.close(); }
});
