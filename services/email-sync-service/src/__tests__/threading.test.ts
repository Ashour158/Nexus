import { describe, expect, it } from 'vitest';
import { parentMessageIds, resolveThread, upsertThread } from '../services/threading.service.js';
import { createFakePrisma } from '../test/fake-prisma.js';

const base = { tenantId: 't1', userId: 'u1', provider: 'gmail' };

describe('sequence-aware threading', () => {
  it('takes In-Reply-To first, then References newest-first', () => {
    const ids = parentMessageIds({
      inReplyTo: '<second@x>',
      references: '<first@x> <second@x> <third@x>',
    });
    expect(ids[0]).toBe('second@x');
    expect(ids).toEqual(['second@x', 'third@x', 'first@x']);
  });

  it('strips angle brackets and ignores an empty header', () => {
    expect(parentMessageIds({ inReplyTo: '  <abc@x>  ', references: '' })).toEqual(['abc@x']);
    expect(parentMessageIds({})).toEqual([]);
  });

  it('joins the parent thread even when the provider reports a different thread id', async () => {
    const prisma = createFakePrisma();
    await prisma.emailMessage.create({
      data: {
        ...base,
        messageId: 'prov-1',
        threadId: 'thread-root',
        rfcMessageId: 'root@x',
        subject: 'Intro',
        from: 'a@client.test',
        to: 'rep@acme.test',
        snippet: '',
        body: 'hello',
        isInbound: true,
        sentAt: new Date('2026-12-01T10:00:00Z'),
      },
    });

    const resolution = await resolveThread(prisma as any, {
      ...base,
      providerThreadId: 'provider-thinks-new',
      rfcMessageId: 'reply@x',
      inReplyTo: 'root@x',
      references: '<root@x>',
    });

    expect(resolution.threadId).toBe('thread-root');
    expect(resolution.correlatedBy).toBe('in-reply-to');
  });

  it('falls back to the provider thread when no ancestor is stored', async () => {
    const prisma = createFakePrisma();
    const resolution = await resolveThread(prisma as any, {
      ...base,
      providerThreadId: 'provider-thread-9',
      rfcMessageId: 'orphan@x',
      inReplyTo: 'unknown@x',
      references: null,
    });
    expect(resolution.threadId).toBe('provider-thread-9');
    expect(resolution.correlatedBy).toBe('provider');
  });

  it('recomputes thread counters from the messages themselves', async () => {
    const prisma = createFakePrisma();
    const thread = await upsertThread(prisma as any, {
      tenantId: 't1',
      userId: 'u1',
      provider: 'gmail',
      threadId: 'thread-1',
      subject: 'Intro',
      snippet: 'hello',
      lastMessageAt: new Date('2026-12-01T10:00:00Z'),
    });
    expect(thread.messageCount).toBe(0);

    await prisma.emailMessage.create({
      data: {
        ...base,
        messageId: 'm1',
        threadId: 'thread-1',
        rfcMessageId: 'm1@x',
        subject: 'Intro',
        from: 'a@client.test',
        to: 'rep@acme.test',
        snippet: 'hello',
        body: 'hello',
        isInbound: true,
        isRead: false,
        sentAt: new Date('2026-12-01T10:00:00Z'),
      },
    });
    const refreshed = await upsertThread(prisma as any, {
      tenantId: 't1',
      userId: 'u1',
      provider: 'gmail',
      threadId: 'thread-1',
      subject: 'Intro',
      snippet: 'hello',
      lastMessageAt: new Date('2026-12-01T10:00:00Z'),
    });
    expect(refreshed.messageCount).toBe(1);
    expect(refreshed.unreadCount).toBe(1);
    expect(refreshed.isRead).toBe(false);
  });
});
