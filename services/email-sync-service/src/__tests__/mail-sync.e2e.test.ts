import { describe, expect, it } from 'vitest';
import { MAILBOX, MAILBOX_USER, makeTestApp } from '../test/helpers.js';

const prospect = { name: 'Dana Reyes', email: 'dana@client.test' };

/**
 * End to end over the provider interface: a message is pushed into the mail
 * provider, pulled through the sync path, and read back out through the API.
 * The stub provider is configured to give every reply its own thread id, which
 * is the failure the header-based threading exists to fix.
 */
describe('email sync → inbox → thread → reply', () => {
  it('threads replies together even when the provider says they are separate', async () => {
    const ctx = await makeTestApp();
    ctx.mail.misThreadReplies = true;

    const root = ctx.mail.push({
      subject: 'Q1 renewal',
      from: `${prospect.name} <${prospect.email}>`,
      to: MAILBOX,
      body: 'Can we talk about the renewal?',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    const reply = ctx.mail.push({
      subject: 'Re: Q1 renewal',
      from: 'rep1@acme.test',
      to: prospect.email,
      body: 'Happy to. Thursday?',
      isInbound: false,
      inReplyTo: root.rfcMessageId,
      references: `<${root.rfcMessageId}>`,
      sentAt: new Date('2026-12-01T10:00:00Z'),
    });
    ctx.mail.push({
      subject: 'Re: Q1 renewal',
      from: `${prospect.name} <${prospect.email}>`,
      to: MAILBOX,
      body: 'Thursday 3pm works.',
      inReplyTo: reply.rfcMessageId,
      references: `<${root.rfcMessageId}> <${reply.rfcMessageId}>`,
      sentAt: new Date('2026-12-01T11:00:00Z'),
    });

    // Every provider thread id is distinct: the provider cannot help us here.
    const providerThreadIds = new Set([...ctx.mail.messages.values()].map((m) => m.providerThreadId));
    expect(providerThreadIds.size).toBe(3);

    const sync = await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(sync.statusCode).toBe(200);
    const syncBody = sync.json();
    expect(syncBody.data.stored).toBe(3);
    expect(syncBody.data.correlated).toBe(2);

    // Read back through the API: one thread, three messages, in sequence order.
    const inbox = await ctx.app.inject({ method: 'GET', url: `/inbox/${MAILBOX_USER}`, headers: ctx.auth });
    expect(inbox.statusCode).toBe(200);
    const threads = inbox.json();
    expect(threads).toHaveLength(1);
    expect(threads[0].messageCount).toBe(3);

    const detail = await ctx.app.inject({ method: 'GET', url: `/threads/${threads[0].threadId}`, headers: ctx.auth });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json();
    expect(detailBody.messages).toHaveLength(3);
    expect(detailBody.messages.map((m: any) => m.body)).toEqual([
      'Can we talk about the renewal?',
      'Happy to. Thursday?',
      'Thursday 3pm works.',
    ]);
    expect(detailBody.messages[2].inReplyTo).toBe(reply.rfcMessageId);

    // Exactly one thread row exists: no duplicate threads from the provider ids.
    const threadRows = await ctx.prisma.emailThread.findMany({ where: { tenantId: 'tenant-acme' } });
    expect(threadRows).toHaveLength(1);

    await ctx.close();
  });

  it('sends a reply with the right headers and keeps the inbound answer in the same thread', async () => {
    const ctx = await makeTestApp();
    ctx.mail.misThreadReplies = true;

    const root = ctx.mail.push({
      subject: 'Q1 renewal',
      from: `${prospect.name} <${prospect.email}>`,
      to: MAILBOX,
      body: 'Can we talk about the renewal?',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });
    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const inbox = (await ctx.app.inject({ method: 'GET', url: `/inbox/${MAILBOX_USER}`, headers: ctx.auth })).json();
    const threadRowId = inbox[0].threadId;

    const sent = await ctx.app.inject({
      method: 'POST',
      url: '/messages/send',
      headers: ctx.auth,
      payload: { userId: MAILBOX_USER, threadId: threadRowId, to: prospect.email, subject: 'Re: Q1 renewal', body: 'Thursday 3pm?' },
    });
    expect(sent.statusCode).toBe(200);
    const sentBody = sent.json();
    expect(sentBody.data.threadId).toBe(root.providerThreadId);

    // The reply carried In-Reply-To and References built from stored messages.
    expect(ctx.mail.sent).toHaveLength(1);
    expect(ctx.mail.sent[0].inReplyTo).toBe(root.rfcMessageId);
    expect(ctx.mail.sent[0].references).toBe(`<${root.rfcMessageId}>`);
    expect(ctx.mail.sent[0].providerThreadId).toBe(root.providerThreadId);

    // The prospect answers our reply: it must land in the same thread.
    ctx.mail.push({
      subject: 'Re: Q1 renewal',
      from: `${prospect.name} <${prospect.email}>`,
      to: MAILBOX,
      body: 'Confirmed, see you then.',
      inReplyTo: sentBody.data.rfcMessageId,
      references: `<${root.rfcMessageId}> <${sentBody.data.rfcMessageId}>`,
      sentAt: new Date(Date.now() + 60_000),
    });

    const resync = await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });
    expect(resync.statusCode).toBe(200);
    expect(resync.json().data.stored).toBe(1);
    expect(resync.json().data.correlated).toBe(1);

    const after = (await ctx.app.inject({ method: 'GET', url: `/inbox/${MAILBOX_USER}`, headers: ctx.auth })).json();
    expect(after).toHaveLength(1);
    expect(after[0].messageCount).toBe(3);

    const detail = (await ctx.app.inject({ method: 'GET', url: `/threads/${after[0].threadId}`, headers: ctx.auth })).json();
    expect(detail.messages.map((m: any) => m.isInbound)).toEqual([true, false, true]);

    await ctx.close();
  });

  it('links a synced message to a contact and deal through the record resolver', async () => {
    const ctx = await makeTestApp({
      resolveRecord: async (_tenantId, email) =>
        email === prospect.email ? { contactId: 'contact-1', dealId: 'deal-1', accountId: 'account-1' } : null,
    });
    ctx.mail.push({
      subject: 'Q1 renewal',
      from: `${prospect.name} <${prospect.email}>`,
      to: MAILBOX,
      body: 'Renewal question',
      sentAt: new Date('2026-12-01T09:00:00Z'),
    });

    await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });

    const inbox = (await ctx.app.inject({ method: 'GET', url: `/inbox/${MAILBOX_USER}`, headers: ctx.auth })).json();
    expect(inbox[0].contactId).toBe('contact-1');
    expect(inbox[0].dealId).toBe('deal-1');

    const byDeal = (await ctx.app.inject({ method: 'GET', url: '/threads?dealId=deal-1', headers: ctx.auth })).json();
    expect(byDeal).toHaveLength(1);

    await ctx.close();
  });
});
