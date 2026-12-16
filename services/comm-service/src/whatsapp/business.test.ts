import { createHmac, randomUUID } from 'node:crypto';
import { expect, it, vi, afterEach } from 'vitest';
import { day, routing, session, syncTemplates, canSend } from './business.js';
import type { CommPrisma } from '../prisma.js';
import { buildCommApp, COMM_APP_URL, describeWithDb } from '../__tests__/support/public-app.js';

const mocks = vi.hoisted(() => ({ sendMessage: vi.fn(), approveCommerceQuote: vi.fn() }));
vi.mock('../channels/whatsapp.channel.js', () => ({ createWhatsAppChannel: () => mocks }));
vi.mock('./commerce.js', () => mocks);
vi.mock('../lib/crm-client.js', () => ({ resolveInboundSender: vi.fn(async () => ({ contactId: 'customer' })) }));
const route = { tenantId: randomUUID(), phoneNumberId: '55', wabaId: '66', tokenEnv: 'WHATSAPP_TEST_TOKEN', secretEnv: 'WHATSAPP_TEST_SECRET' };
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('requires opt-in and closes the session at exactly 24 hours', () => {
  const last = new Date(0);
  expect(session(undefined, last, day - 1)).toBe('NoConsent');
  expect(session(false, last, day - 1)).toBe('OptedOut');
  expect(session(true, undefined)).toBe('TemplateOnly');
  expect(session(true, last, day - 1)).toBe('SessionOpen24h');
  expect(session(true, last, day)).toBe('TemplateOnly');
});
it('refuses duplicate phone routing', () => {
  vi.stubEnv('WHATSAPP_ROUTES', JSON.stringify([route, { ...route, tenantId: 'b' }]));
  expect(() => routing()).toThrow('Ambiguous');
});
it('replaces the HSM catalog only after paginating and filtering by status', async () => {
  const template = { name: 'update', language: 'en_US', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hello {{1}}' }] };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ ...template, status: 'PAUSED' }], paging: { next: 'untrusted', cursors: { after: 'abc' } } }))
    .mockResolvedValueOnce(Response.json({ data: [{ ...template, status: 'APPROVED' }] })));
  const db = { $transaction: (handler: (tx: unknown) => unknown) => handler(db),
    whatsAppTemplate: { deleteMany: vi.fn(), createMany: vi.fn() } };
  const list = await syncTemplates(db as unknown as CommPrisma, { ...route, token: 'abc' });
  expect(list).toHaveLength(1);
  expect(list[0]?.body).toBe('Hello {{1}}');
  expect(db.whatsAppTemplate.createMany).toHaveBeenCalledWith({ data: list });
});

describeWithDb('WhatsApp buyer session', COMM_APP_URL, () => {
  it('checks raw signatures, binds the quote and code, handles replays once and honors STOP', async () => {
    vi.stubEnv('WHATSAPP_ROUTES', JSON.stringify([route]));
    vi.stubEnv(route.tokenEnv, 'token'); vi.stubEnv(route.secretEnv, 'business-secret');
    const { app, owner, close } = await buildCommApp();
    const key = { tenantId: route.tenantId, phoneNumberId: route.phoneNumberId, recipient: '+14155552671' };
    const post = async (id: string, text: string, secret = 'business-secret') => {
      const msg = { id, timestamp: String(Math.floor(Date.now() / 1000)), from: '14155552671',
        ...(text.startsWith('approve:') ? { interactive: { button_reply: { id: text } } } : { text: { body: text } }) };
      const payload = JSON.stringify({ entry: [{ id: '66', changes: [{ value: { metadata: { phone_number_id: '55' }, messages: [msg] } }] }] });
      return app.inject({ method: 'POST', url: '/api/v1/whatsapp/webhook/status', payload,
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex') } });
    };
    mocks.sendMessage.mockResolvedValue({ messageId: 'outbound' });
    mocks.approveCommerceQuote.mockResolvedValue({ invoiceNumber: 'INV-1', invoiceId: 'invoice', orderId: 'order', clearanceId: 'ok', paymentUrl: 'https://example.test/pay' });
    try {
      expect((await post('bad', 'START', 'other-secret')).statusCode).toBe(403);
      expect((await post('start', 'START')).statusCode).toBe(200);
      const row = await owner.whatsAppQuoteApproval.create({ data: {
        ...key, quoteId: 'quote', quoteHash: 'a'.repeat(64), requestedBy: 'rep', expiresAt: new Date(Date.now() + day),
      } });
      expect((await post('button', 'approve:' + row.id)).statusCode).toBe(200);
      const code = mocks.sendMessage.mock.calls[0]![0].text.match(/\d{6}/)[0];
      expect((await post('wrong', '000000')).statusCode).toBe(200);
      expect(mocks.approveCommerceQuote).not.toHaveBeenCalled();
      expect((await post('decision', code)).statusCode).toBe(200);
      expect((await post('decision', code)).statusCode).toBe(200);
      expect(mocks.approveCommerceQuote).toHaveBeenCalledTimes(1);
      expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
      expect(await owner.whatsAppQuoteApproval.findFirst({ where: key })).toMatchObject({ status: 'COMPLETED', otpHash: null });
      expect((await post('stop', 'STOP')).statusCode).toBe(200);
      expect(await canSend(owner, { ...route, token: 'token' }, key.recipient, 'text')).toBe(false);
      expect(await owner.whatsAppMessage.count({ where: { tenantId: key.tenantId, body: code } })).toBe(0);
    } finally {
      await owner.whatsAppQuoteApproval.deleteMany({ where: key });
      await owner.whatsAppConsent.deleteMany({ where: key });
      await owner.whatsAppMessage.deleteMany({ where: { tenantId: key.tenantId } });
      await close();
    }
  }, 30000);
});
