/**
 * The public comm surfaces, driven as an anonymous caller against a real database
 * as the non-owner application role.
 *
 * WHAT THIS PROVES, PER ROUTE
 *   - an email open and a click are recorded against the row the tracking token
 *     names, and the write lands (it used to update zero rows in silence);
 *   - a token that does not verify gets a 401, including one of the wrong length
 *     (which used to throw out of timingSafeEqual and 500);
 *   - a verified token for a row that does not exist gets a 404;
 *   - the tracking pin admits nothing when the setting is absent, empty or wrong;
 *   - the WhatsApp status webhook requires Meta's signature, refuses with 503 when
 *     the secret is unset, and updates only the row the wamid names;
 *   - NEGATIVE CONTROL for both: drop the pin and the write stops landing;
 *   - an authenticated request still returns its own tenant's rows.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { expectPinContract } from '@nexus/service-utils/testing';
import { findOutboxRowForTracking } from '../lib/pinned-lookup.js';
import { createHmac } from 'node:crypto';
import {
  buildCommApp,
  COMM_APP_URL,
  describeWithDb,
  jwtFor,
  META_APP_SECRET,
  resetCommDb,
  rowsVisibleWithSetting,
  TENANT_A,
  TENANT_B,
  TRACKING_SECRET,
  type CommTestApp,
} from './support/public-app.js';

const TRACKING_SETTING = 'app.comm_tracking_message_id';
const WAMID_SETTING = 'app.comm_wamid';

function trackingToken(messageId: string): string {
  return createHmac('sha256', TRACKING_SECRET).update(messageId).digest('hex');
}

function signMeta(body: string): string {
  return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
}

describeWithDb('public comm surfaces under row-level security', COMM_APP_URL, () => {
  let ctx: CommTestApp;

  beforeAll(async () => {
    ctx = await buildCommApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetCommDb(ctx.owner);
  });

  async function seedOutbox(tenantId: string, id: string) {
    return ctx.owner.commOutbox.create({
      data: { id, tenantId, channel: 'EMAIL', to: 'buyer@example.com', subject: 'Hi', body: 'Hello', status: 'SENT' },
    });
  }

  async function seedWhatsApp(tenantId: string, externalId: string) {
    return ctx.owner.whatsAppMessage.create({
      data: { tenantId, direction: 'OUTBOUND', from: 'system', to: '20100000000', body: 'hi', status: 'SENT', externalId },
    });
  }

  // ── email open / click tracking ─────────────────────────────────────────
  it('satisfies the pin contract: the raw client reads the pinned row, the scoped client is refused', async () => {
    const row = await seedOutbox(TENANT_A, 'msg-contract');
    await expectPinContract({
      label: 'comm_tracking_message_pin',
      pinClient: ctx.prisma,
      lookup: (client) => findOutboxRowForTracking(client as never, 'msg-contract'),
      expectedId: row.id,
    });
  });
  it('records an open and a click for the message the token names', async () => {
    await seedOutbox(TENANT_A, 'msg-a');
    await seedOutbox(TENANT_B, 'msg-b');

    const open = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/track?trackingToken=${trackingToken('msg-a')}`,
      payload: { messageId: 'msg-a', kind: 'open' },
    });
    expect(open.statusCode).toBe(200);

    const click = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/track?trackingToken=${trackingToken('msg-a')}`,
      payload: { messageId: 'msg-a', kind: 'click' },
    });
    expect(click.statusCode).toBe(200);

    const stored = await ctx.owner.commOutbox.findUnique({ where: { id: 'msg-a' } });
    expect(stored?.openedAt).toBeInstanceOf(Date);
    expect(stored?.clickedAt).toBeInstanceOf(Date);
    expect(stored?.status).toBe('DELIVERED');

    // A second tenant's message is untouched by that token.
    const other = await ctx.owner.commOutbox.findUnique({ where: { id: 'msg-b' } });
    expect(other?.openedAt).toBeNull();

    // And a second tenant's own token works just as well.
    const secondTenant = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/track?trackingToken=${trackingToken('msg-b')}`,
      payload: { messageId: 'msg-b', kind: 'open' },
    });
    expect(secondTenant.statusCode).toBe(200);
    expect((await ctx.owner.commOutbox.findUnique({ where: { id: 'msg-b' } }))?.openedAt).toBeInstanceOf(Date);
  });

  it('rejects a token that does not verify, and a malformed one, without a 500', async () => {
    await seedOutbox(TENANT_A, 'msg-a');

    const forged = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/track?trackingToken=deadbeef',
      payload: { messageId: 'msg-a', kind: 'open' },
    });
    expect(forged.statusCode).toBe(401);

    // Wrong LENGTH: crypto.timingSafeEqual throws on mismatched buffers, which used
    // to surface as a 500.
    const short = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/track?trackingToken=abc',
      payload: { messageId: 'msg-a', kind: 'open' },
    });
    expect(short.statusCode).toBe(401);

    // No token at all.
    const missing = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/track',
      payload: { messageId: 'msg-a', kind: 'open' },
    });
    expect(missing.statusCode).toBe(401);

    // A valid token for an id we never issued.
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/track?trackingToken=${trackingToken('msg-never-sent')}`,
      payload: { messageId: 'msg-never-sent', kind: 'open' },
    });
    expect(unknown.statusCode).toBe(404);

    expect((await ctx.owner.commOutbox.findUnique({ where: { id: 'msg-a' } }))?.openedAt).toBeNull();
  });

  it('admits nothing when the tracking setting is absent, empty or wrong', async () => {
    await seedOutbox(TENANT_A, 'msg-a');
    const sql = 'SELECT count(*) FROM "CommOutbox"';

    expect(await rowsVisibleWithSetting(ctx.prisma, TRACKING_SETTING, null, sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, TRACKING_SETTING, '', sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, TRACKING_SETTING, 'msg-zzz', sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, TRACKING_SETTING, 'msg-a', sql)).toBe(1);
  });

  it('negative control: without the tracking pin the open is not recorded', async () => {
    await seedOutbox(TENANT_A, 'msg-a');

    await ctx.owner.$executeRawUnsafe('DROP POLICY comm_tracking_message_pin ON "CommOutbox"');
    try {
      const broken = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/webhooks/track?trackingToken=${trackingToken('msg-a')}`,
        payload: { messageId: 'msg-a', kind: 'open' },
      });
      // The route cannot resolve the row, so it refuses instead of silently no-oping.
      expect(broken.statusCode).toBe(404);
      expect((await ctx.owner.commOutbox.findUnique({ where: { id: 'msg-a' } }))?.openedAt).toBeNull();
    } finally {
      await ctx.owner.$executeRawUnsafe(
        'CREATE POLICY comm_tracking_message_pin ON "CommOutbox" USING ("id" = nexus_comm_tracking_message_id()) WITH CHECK (false)'
      );
    }

    const restored = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/track?trackingToken=${trackingToken('msg-a')}`,
      payload: { messageId: 'msg-a', kind: 'open' },
    });
    expect(restored.statusCode).toBe(200);
    expect((await ctx.owner.commOutbox.findUnique({ where: { id: 'msg-a' } }))?.openedAt).toBeInstanceOf(Date);
  });

  // ── WhatsApp delivery status ────────────────────────────────────────────
  it('applies a signed delivery status to the row the wamid names', async () => {
    await seedWhatsApp(TENANT_A, 'wamid.alpha');
    await seedWhatsApp(TENANT_B, 'wamid.beta');

    const body = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.alpha', status: 'delivered', timestamp: '1' }] } }] }],
    });

    const unsigned = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/whatsapp/webhook/status',
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(unsigned.statusCode).toBe(403);

    const signed = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/whatsapp/webhook/status',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body) },
      payload: body,
    });
    expect(signed.statusCode).toBe(200);

    const alpha = await ctx.owner.whatsAppMessage.findFirst({ where: { externalId: 'wamid.alpha' } });
    const beta = await ctx.owner.whatsAppMessage.findFirst({ where: { externalId: 'wamid.beta' } });
    expect(alpha?.status).toBe('DELIVERED');
    // Only the row the wamid named changed.
    expect(beta?.status).toBe('SENT');

    // A wamid that names nothing is skipped, not an error.
    const unknownBody = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.unknown', status: 'read', timestamp: '1' }] } }] }],
    });
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/whatsapp/webhook/status',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(unknownBody) },
      payload: unknownBody,
    });
    expect(unknown.statusCode).toBe(200);
  });

  it('refuses delivery statuses with 503 when the app secret is unset', async () => {
    await seedWhatsApp(TENANT_A, 'wamid.alpha');
    const body = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.alpha', status: 'read', timestamp: '1' }] } }] }],
    });

    const previous = process.env.WHATSAPP_APP_SECRET;
    delete process.env.WHATSAPP_APP_SECRET;
    try {
      const response = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/whatsapp/webhook/status',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body) },
        payload: body,
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.message).toContain('WHATSAPP_APP_SECRET');
      expect((await ctx.owner.whatsAppMessage.findFirst({ where: { externalId: 'wamid.alpha' } }))?.status).toBe('SENT');
    } finally {
      process.env.WHATSAPP_APP_SECRET = previous;
    }
  });

  it('admits nothing when the wamid setting is absent, empty or wrong', async () => {
    await seedWhatsApp(TENANT_A, 'wamid.alpha');
    const sql = 'SELECT count(*) FROM "WhatsAppMessage"';

    expect(await rowsVisibleWithSetting(ctx.prisma, WAMID_SETTING, null, sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, WAMID_SETTING, '', sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, WAMID_SETTING, 'wamid.nope', sql)).toBe(0);
    expect(await rowsVisibleWithSetting(ctx.prisma, WAMID_SETTING, 'wamid.alpha', sql)).toBe(1);
  });

  it('negative control: without the wamid pin the delivery status does not land', async () => {
    await seedWhatsApp(TENANT_A, 'wamid.alpha');
    const body = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.alpha', status: 'read', timestamp: '1' }] } }] }],
    });

    await ctx.owner.$executeRawUnsafe('DROP POLICY comm_wamid_pin ON "WhatsAppMessage"');
    try {
      const response = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/whatsapp/webhook/status',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body) },
        payload: body,
      });
      expect(response.statusCode).toBe(200);
      expect((await ctx.owner.whatsAppMessage.findFirst({ where: { externalId: 'wamid.alpha' } }))?.status).toBe('SENT');
    } finally {
      await ctx.owner.$executeRawUnsafe(
        'CREATE POLICY comm_wamid_pin ON "WhatsAppMessage" USING ("externalId" = nexus_comm_wamid()) WITH CHECK (false)'
      );
    }
  });

  // ── authenticated routes still work ──────────────────────────────────────
  it('keeps an authenticated outbox listing inside its own tenant', async () => {
    await seedOutbox(TENANT_A, 'msg-a');
    await seedOutbox(TENANT_B, 'msg-b');

    const asA = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/outbox',
      headers: { authorization: `Bearer ${jwtFor(ctx.app, TENANT_A, ['settings:read'])}` },
    });
    expect(asA.statusCode).toBe(200);
    const rows = asA.json().data.data as Array<{ id: string }>;
    expect(rows.map((row) => row.id)).toEqual(['msg-a']);

    const anonymous = await ctx.app.inject({ method: 'GET', url: '/api/v1/outbox' });
    expect(anonymous.statusCode).toBe(401);
  });
});
