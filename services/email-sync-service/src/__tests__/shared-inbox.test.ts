import { describe, expect, it } from 'vitest';
import { MAILBOX, MAILBOX_USER, OTHER_USER, makeTestApp } from '../test/helpers.js';

async function seedTwoThreads(ctx: Awaited<ReturnType<typeof makeTestApp>>) {
  ctx.mail.push({
    subject: 'Renewal — Acme',
    from: 'dana@acme-client.test',
    to: MAILBOX,
    body: 'Renewal question',
    sentAt: new Date('2026-12-01T09:00:00Z'),
  });
  ctx.mail.push({
    subject: 'Invoice copy',
    from: 'finance@other-client.test',
    to: MAILBOX,
    body: 'Please find the invoice',
    sentAt: new Date('2026-12-02T09:00:00Z'),
  });
  await ctx.app.inject({ method: 'POST', url: `/sync/${MAILBOX_USER}`, headers: ctx.auth });
  return (await ctx.app.inject({ method: 'GET', url: '/threads', headers: ctx.auth })).json();
}

describe('shared inbox: assignment, ownership, presence', () => {
  it('lists every mailbox thread for the tenant, unassigned to start', async () => {
    const ctx = await makeTestApp();
    const threads = await seedTwoThreads(ctx);
    expect(threads).toHaveLength(2);
    expect(threads.every((t: any) => t.assigneeId === null)).toBe(true);
    expect(threads[0].lastMessageAt >= threads[1].lastMessageAt).toBe(true);
    await ctx.close();
  });

  it('claims a thread, refuses a second claim, and releases it', async () => {
    const ctx = await makeTestApp();
    const threads = await seedTwoThreads(ctx);
    const threadId = threads[0].id;

    const claim = await ctx.app.inject({ method: 'POST', url: `/threads/${threadId}/claim`, headers: ctx.auth });
    expect(claim.statusCode).toBe(200);
    expect(claim.json().assigneeId).toBe(MAILBOX_USER);
    expect(claim.json().assignedBy).toBe(MAILBOX_USER);

    const stolen = await ctx.app.inject({ method: 'POST', url: `/threads/${threadId}/claim`, headers: ctx.authFor(OTHER_USER) });
    expect(stolen.statusCode).toBe(409);
    expect(stolen.json().error.code).toBe('THREAD_ALREADY_ASSIGNED');
    expect(stolen.json().error.assigneeId).toBe(MAILBOX_USER);

    // A manager can reassign deliberately.
    const reassigned = await ctx.app.inject({
      method: 'POST',
      url: `/threads/${threadId}/assign`,
      headers: ctx.auth,
      payload: { assigneeId: OTHER_USER, force: true },
    });
    expect(reassigned.statusCode).toBe(200);
    expect(reassigned.json().assigneeId).toBe(OTHER_USER);

    const released = await ctx.app.inject({
      method: 'POST',
      url: `/threads/${threadId}/assign`,
      headers: ctx.auth,
      payload: { assigneeId: null },
    });
    expect(released.statusCode).toBe(200);
    expect(released.json().assigneeId).toBeNull();
    expect(released.json().assignedAt).toBeNull();
    expect(released.json().assignedBy).toBe(MAILBOX_USER);

    await ctx.close();
  });

  it('shows who else is looking at a thread', async () => {
    const ctx = await makeTestApp();
    const threads = await seedTwoThreads(ctx);
    const threadId = threads[0].id;

    const beat = await ctx.app.inject({
      method: 'POST',
      url: `/threads/${threadId}/presence`,
      headers: ctx.authFor(OTHER_USER),
      payload: { mode: 'composing' },
    });
    expect(beat.statusCode).toBe(200);

    const detail = await ctx.app.inject({ method: 'GET', url: `/threads/${threadId}`, headers: ctx.auth });
    expect(detail.statusCode).toBe(200);
    const presence = detail.json().presence;
    expect(presence).toHaveLength(1);
    expect(presence[0].userId).toBe(OTHER_USER);
    expect(presence[0].mode).toBe('composing');
    expect(presence[0].stale).toBe(false);

    const who = await ctx.app.inject({ method: 'GET', url: `/presence?threadIds=${threadId}`, headers: ctx.auth });
    expect(who.json()).toHaveLength(1);

    // A stale heartbeat drops out of the live view.
    await ctx.prisma.threadPresence.updateMany({
      where: { threadId },
      data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) },
    });
    const stale = await ctx.app.inject({ method: 'GET', url: `/presence?threadIds=${threadId}`, headers: ctx.auth });
    expect(stale.json()).toHaveLength(0);

    await ctx.close();
  });

  it('attaches a thread to a record and filters the inbox by that record', async () => {
    const ctx = await makeTestApp();
    const threads = await seedTwoThreads(ctx);
    const threadId = threads[0].id;

    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/threads/${threadId}`,
      headers: ctx.auth,
      payload: { dealId: 'deal-42', contactId: 'contact-42' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().dealId).toBe('deal-42');

    // The messages of the thread carry the same link, so a message-level query agrees.
    const messages = await ctx.prisma.emailMessage.findMany({ where: { threadId: threads[0].providerThreadId } });
    expect(messages.every((m: any) => m.dealId === 'deal-42')).toBe(true);

    const filtered = await ctx.app.inject({ method: 'GET', url: '/threads?dealId=deal-42', headers: ctx.auth });
    expect(filtered.json()).toHaveLength(1);

    const closed = await ctx.app.inject({
      method: 'PATCH',
      url: `/threads/${threadId}`,
      headers: ctx.auth,
      payload: { status: 'CLOSED' },
    });
    expect(closed.json().status).toBe('CLOSED');
    const openOnly = await ctx.app.inject({ method: 'GET', url: '/threads?status=OPEN', headers: ctx.auth });
    expect(openOnly.json()).toHaveLength(1);

    await ctx.close();
  });

  it('keeps tenants apart', async () => {
    const ctx = await makeTestApp();
    const threads = await seedTwoThreads(ctx);
    const otherTenant = await ctx.app.inject({ method: 'GET', url: '/threads', headers: ctx.authFor(MAILBOX_USER, 'tenant-other') });
    expect(otherTenant.json()).toHaveLength(0);

    const notMine = await ctx.app.inject({
      method: 'POST',
      url: `/threads/${threads[0].id}/claim`,
      headers: ctx.authFor(MAILBOX_USER, 'tenant-other'),
    });
    expect(notMine.statusCode).toBe(404);

    await ctx.close();
  });
});
