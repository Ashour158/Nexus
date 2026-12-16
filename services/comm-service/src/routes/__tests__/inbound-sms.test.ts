import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveInboundSender } from '../../lib/crm-client.js';
import { registerInboundSmsRoutes } from '../inbound-sms.routes.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('uses the same canonical identity for a tenant-local SMS and an international WhatsApp sender', async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-token');
  vi.stubEnv('PHONE_COUNTRY_BY_TENANT', '{"tenant":"SA"}');
  const lookup = vi.fn(async () => Response.json({ success: true, data: { outcome: 'found', contactId: 'contact' } }));
  vi.stubGlobal('fetch', lookup);
  const app = Fastify();
  await registerInboundSmsRoutes(app);
  const request = { method: 'POST' as const, url: '/api/v1/internal/sms/resolve-sender', payload: { from: '055 123 4567' } };
  const headers = { 'x-service-token': 'test-token', 'x-tenant-id': 'tenant' };
  try {
    expect((await app.inject(request)).statusCode).toBe(401);
    expect((await app.inject({ ...request, headers, payload: { from: 'not a number' } })).statusCode).toBe(422);
    expect(lookup).not.toHaveBeenCalled();
    const sms = await app.inject({ ...request, headers });
    const whatsapp = await resolveInboundSender('tenant', '966551234567', 'WHATSAPP');
    expect(sms.json().data).toEqual({ outcome: 'found', phoneE164: '+966551234567', contactId: 'contact' });
    expect(whatsapp).toEqual(sms.json().data);
    expect(lookup).toHaveBeenCalledWith(expect.stringContaining('/api/v1/internal/contacts/resolve-sender'), expect.objectContaining({
      headers: expect.objectContaining(headers), body: JSON.stringify({ phoneE164: '+966551234567' }),
    }));
  } finally { await app.close(); }
});

it('distinguishes a shared number from a failed lookup and does not trust ambiguous IDs', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: { outcome: 'ambiguous', leadId: 'one' } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { outcome: 'found', contactId: 'one', leadId: 'two' } }))
    .mockRejectedValueOnce(new Error('CRM unavailable')));
  const resolve = () => resolveInboundSender('tenant', '201012345678', 'WHATSAPP');
  expect(await resolve()).toEqual({ outcome: 'ambiguous', phoneE164: '+201012345678' });
  expect((await resolve()).outcome).toBe('unavailable');
  expect((await resolve()).outcome).toBe('unavailable');
});
