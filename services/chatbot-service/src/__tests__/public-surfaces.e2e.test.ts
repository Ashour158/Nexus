/**
 * The public chatbot surfaces, driven as an anonymous caller against a real
 * database as the non-owner application role.
 *
 * WHAT THIS PROVES, PER ROUTE
 *   - the telegram and whatsapp webhooks write the conversation and both messages
 *     for the bot's tenant, and the tenant comes from config, not from the caller;
 *   - the same insert WITHOUT a tenant binding is rejected by the policy, which is
 *     what makes the binding the thing that works rather than a coincidence;
 *   - the widget opens a session with a verified embed key, and a second tenant's
 *     key opens a session under that tenant;
 *   - a session token reads and writes its own conversation; a bogus token gets a
 *     404 and a second tenant's token still works;
 *   - the session pin admits nothing when the setting is absent, empty or wrong;
 *   - NEGATIVE CONTROL: drop the pin and the valid session token 404s;
 *   - an authenticated request still returns its own tenant's rows.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { expectPinContract } from '@nexus/service-utils/testing';
import { findWebConversationBySessionToken } from '../lib/pinned-lookup.js';
import { createHmac } from 'node:crypto';
import {
  buildChatbotApp,
  CHATBOT_APP_URL,
  describeWithDb,
  jwtFor,
  resetChatbotDb,
  rowsVisibleWithSetting,
  TENANT_A,
  TENANT_B,
  type ChatbotTestApp,
} from './support/public-app.js';

const CHAT_SESSION_SETTING = 'app.chat_session_token';
const TELEGRAM_SECRET = 'telegram-webhook-secret';
const META_SECRET = 'meta-app-secret';
const EMBED_KEYS = `key-alpha:${TENANT_A},key-beta:${TENANT_B}`;

function signMeta(body: string, secret = META_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describeWithDb('public chatbot surfaces under row-level security', CHATBOT_APP_URL, () => {
  let ctx: ChatbotTestApp;

  beforeAll(async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = TELEGRAM_SECRET;
    process.env.TELEGRAM_WEBHOOK_TENANT_ID = TENANT_A;
    process.env.WHATSAPP_APP_SECRET = META_SECRET;
    process.env.WHATSAPP_WEBHOOK_TENANT_ID = TENANT_A;
    process.env.CHAT_EMBED_KEYS = EMBED_KEYS;
    process.env.NODE_ENV = 'test';
    ctx = await buildChatbotApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetChatbotDb(ctx.owner);
  });

  async function openWidgetSession(embedKey: string): Promise<{ id: string; sessionToken: string; tenantId: string }> {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/chat/session',
      payload: { embedKey, name: 'Visitor' },
    });
    expect(response.statusCode).toBe(201);
    const data = response.json().data as { sessionId: string; sessionToken: string; tenantId: string };
    return { id: data.sessionId, sessionToken: data.sessionToken, tenantId: data.tenantId };
  }

  // ── bot webhooks: tenant from config ─────────────────────────────────────
  it('writes a telegram turn for the bot tenant, and the policy rejects the same insert without a tenant', async () => {
    const payload = { message: { text: 'hello', chat: { id: 4242 } } };
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/telegram',
      headers: { 'x-telegram-bot-api-secret-token': TELEGRAM_SECRET },
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });

    const conversations = await ctx.owner.conversation.findMany({ where: { channel: 'TELEGRAM' } });
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({ tenantId: TENANT_A, externalId: '4242' });

    const messages = await ctx.owner.conversationMessage.findMany({
      where: { conversationId: conversations[0]!.id },
    });
    expect(messages.map((m) => m.direction).sort()).toEqual(['INBOUND', 'OUTBOUND']);

    // The reply went out to Telegram, and we can say what we would have sent.
    const telegram = ctx.outbound.find((c) => c.url.includes('api.telegram.org'));
    expect(telegram).toBeDefined();
    expect(telegram!.body).toContain('4242');

    // NEGATIVE CONTROL for the binding: the same insert as the app role with no
    // tenant in scope is refused by the policy, so the write above only works
    // because the route bound the tenant.
    await expect(
      ctx.prisma.conversation.create({
        data: { tenantId: TENANT_A, channel: 'TELEGRAM', externalId: 'unbound', state: 'IDLE' },
      })
    ).rejects.toThrow();

    // A wrong secret never reaches the handler.
    const forged = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/telegram',
      headers: { 'x-telegram-bot-api-secret-token': 'not-the-secret' },
      payload,
    });
    expect(forged.statusCode).toBe(403);
  });

  it('writes a whatsapp turn only for a signed payload', async () => {
    const body = JSON.stringify({
      entry: [{ changes: [{ value: { messages: [{ type: 'text', from: '20100000000', text: { body: 'hi' } }] } }] }],
    });

    const unsigned = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/whatsapp',
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(unsigned.statusCode).toBe(403);

    const signed = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/whatsapp',
      headers: { 'x-hub-signature-256': signMeta(body), 'content-type': 'application/json' },
      payload: body,
    });
    expect(signed.statusCode).toBe(200);

    const sent = ctx.outbound.find((c) => c.url.includes('graph.facebook.com'));
    expect(sent).toBeDefined();
    expect(sent!.body).toContain('20100000000');

    const conversations = await ctx.owner.conversation.findMany({ where: { channel: 'WHATSAPP' } });
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({ tenantId: TENANT_A, externalId: '20100000000' });
  });

  // ── widget: tenant from the embed key ────────────────────────────────────
  it('opens a widget session for the tenant the embed key names, and for a second tenant', async () => {
    const a = await openWidgetSession('key-alpha');
    expect(a.tenantId).toBe(TENANT_A);
    const b = await openWidgetSession('key-beta');
    expect(b.tenantId).toBe(TENANT_B);

    const stored = await ctx.owner.conversation.findMany({ orderBy: { createdAt: 'asc' } });
    expect(stored.map((row) => row.tenantId)).toEqual([TENANT_A, TENANT_B]);

    // No embed key, no session: a bare tenantId is not trusted here.
    const anonymous = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/chat/session',
      payload: { tenantId: TENANT_A },
    });
    expect(anonymous.statusCode).toBe(403);
  });

  it('serves and advances a session by its token, and refuses a bogus one', async () => {
    const session = await openWidgetSession('key-alpha');

    const sent = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/chat/session/${session.id}/message`,
      headers: { 'x-session-token': session.sessionToken },
      payload: { message: 'hello there' },
    });
    expect(sent.statusCode).toBe(200);
    expect(typeof sent.json().data.reply).toBe('string');

    const transcript = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/chat/session/${session.id}`,
      headers: { 'x-session-token': session.sessionToken },
    });
    expect(transcript.statusCode).toBe(200);
    expect(transcript.json().data.messages.length).toBeGreaterThanOrEqual(2);

    const bogus = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/chat/session/${session.id}`,
      headers: { 'x-session-token': 'not-a-real-token' },
    });
    expect(bogus.statusCode).toBe(404);

    // A session token for a different conversation id does not reach this one.
    const other = await openWidgetSession('key-beta');
    const crossed = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/chat/session/${session.id}`,
      headers: { 'x-session-token': other.sessionToken },
    });
    expect(crossed.statusCode).toBe(404);

    // A second tenant's own session still works.
    const otherOwn = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/chat/session/${other.id}`,
      headers: { 'x-session-token': other.sessionToken },
    });
    expect(otherOwn.statusCode).toBe(200);
  });

  it('admits nothing when the session setting is absent, empty or wrong', async () => {
    await openWidgetSession('key-alpha');
    const sql = 'SELECT count(*) FROM "Conversation" WHERE "sessionToken" IS NOT NULL';
    const session = await ctx.owner.conversation.findFirst({ where: { channel: 'WEB' } });

    expect(await rowsVisibleWithSetting(ctx.prisma, CHAT_SESSION_SETTING, null, sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, CHAT_SESSION_SETTING, '', sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, CHAT_SESSION_SETTING, 'nope', sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, CHAT_SESSION_SETTING, session!.sessionToken!, sql)).toBe(1);
  });

  it('satisfies the pin contract: the raw client reads the pinned row, the scoped client is refused', async () => {
    const conversation = await ctx.owner.conversation.create({
      data: {
        tenantId: TENANT_A,
        channel: 'WEB',
        externalId: 'contract-web',
        state: 'IDLE',
        sessionToken: 'contract-session-token',
      },
    });
    await expectPinContract({
      label: 'chat_session_token_pin',
      pinClient: ctx.prisma,
      lookup: (client) => findWebConversationBySessionToken(client as never, 'contract-session-token'),
      expectedId: conversation.id,
    });
  });

  it('negative control: without the session pin the valid token gets a 404', async () => {
    const session = await openWidgetSession('key-alpha');

    const works = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/chat/session/${session.id}`,
      headers: { 'x-session-token': session.sessionToken },
    });
    expect(works.statusCode).toBe(200);

    await ctx.owner.$executeRawUnsafe('DROP POLICY chat_session_token_pin ON "Conversation"');
    try {
      const broken = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/chat/session/${session.id}`,
        headers: { 'x-session-token': session.sessionToken },
      });
      expect(broken.statusCode).toBe(404);
    } finally {
      await ctx.owner.$executeRawUnsafe(
        'CREATE POLICY chat_session_token_pin ON "Conversation" USING ("sessionToken" = nexus_chat_session_token()) WITH CHECK (false)'
      );
    }

    const restored = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/chat/session/${session.id}`,
      headers: { 'x-session-token': session.sessionToken },
    });
    expect(restored.statusCode).toBe(200);
  });

  // ── authenticated routes still work ──────────────────────────────────────
  it('keeps an authenticated conversation list inside its own tenant', async () => {
    const alpha = await openWidgetSession('key-alpha');
    const beta = await openWidgetSession('key-beta');

    const asA = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/conversations',
      headers: { authorization: `Bearer ${jwtFor(ctx.app, TENANT_A, ['settings:read'])}` },
    });
    expect(asA.statusCode).toBe(200);
    const rowsA = asA.json().data as Array<{ id: string }>;
    expect(rowsA.map((row) => row.id)).toEqual([alpha.id]);
    expect(rowsA.map((row) => row.id)).not.toContain(beta.id);

    const anonymous = await ctx.app.inject({ method: 'GET', url: '/api/v1/conversations' });
    expect(anonymous.statusCode).toBe(401);
  });
});
