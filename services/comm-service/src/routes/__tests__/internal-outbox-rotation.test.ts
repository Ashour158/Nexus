import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerInternalOutboxRoutes } from '../internal-outbox.routes.js';

/**
 * The two broadcast routes accept the previous token during a rotation window.
 *
 * They compared `x-service-token` to INTERNAL_SERVICE_TOKEN themselves, exact match,
 * current token only. Every other internal route in the mesh goes through the shared
 * verifier, which accepts INTERNAL_SERVICE_TOKEN_PREVIOUS as well, so during a rotation
 * these two 401'd while the rest of the mesh was fine - and a cadence broadcast step
 * failing mid-window leaves a clean log everywhere else.
 */

const CURRENT = 'token-new';
const PREVIOUS = 'token-old';

function outbox() {
  const emails: string[] = [];
  const sms: string[] = [];
  return {
    emails,
    sms,
    service: {
      queueEmail: async (_tenantId: string, input: { to: string }) => {
        emails.push(input.to);
        return {};
      },
      queueSms: async (_tenantId: string, input: { to: string }) => {
        sms.push(input.to);
        return {};
      },
    },
  };
}

async function app(service: unknown): Promise<FastifyInstance> {
  const instance = Fastify();
  await registerInternalOutboxRoutes(instance, service as never);
  await instance.ready();
  return instance;
}

const originalCurrent = process.env.INTERNAL_SERVICE_TOKEN;
const originalPrevious = process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;

beforeEach(() => {
  process.env.INTERNAL_SERVICE_TOKEN = CURRENT;
  process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = PREVIOUS;
});

afterEach(() => {
  if (originalCurrent === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
  else process.env.INTERNAL_SERVICE_TOKEN = originalCurrent;
  if (originalPrevious === undefined) delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
  else process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = originalPrevious;
});

const emailBody = {
  tenantId: 'tenant-1',
  recipients: ['dana@client.test'],
  subject: 'Hello',
  htmlBody: '<p>Hello</p>',
};
const smsBody = { tenantId: 'tenant-1', recipients: ['+201000000000'], body: 'Hello' };

describe('internal outbox broadcast routes during a rotation window', () => {
  it('binds receipt reads and provider outcomes to the authenticated tenant', async () => {
    const id = 'clp0000000000000000000001';
    const instance = await app({
      cadenceReceipts: async (tenant: string) => tenant === 'a' ? [{ executionId: id, status: 'SENT' }] : [],
      cadenceOutcome: async (tenant: string, executionId: string, status: string) => ({ tenant, executionId, status }),
    });
    try {
      const read = (tenant: string, token: string) => instance.inject({
        url: '/api/v1/internal/outbox/cadence-receipts', method: 'POST',
        headers: { 'x-service-token': token, 'x-tenant-id': tenant }, payload: { executionIds: [id] },
      });
      expect((await read('a', 'invalid')).statusCode).toBe(401);
      expect((await read('b', CURRENT)).json().data).toEqual([]);
      expect((await read('a', CURRENT)).json().data[0].status).toBe('SENT');
      const receipt = await instance.inject({ method: 'POST', url: '/api/v1/internal/outbox/cadence-outcome',
        headers: { 'x-service-token': CURRENT, 'x-tenant-id': 'a' },
        payload: { tenantId: 'b', executionId: id, reference: 'mail-1', status: 'BOUNCED' } });
      expect(receipt.json().data).toEqual({ tenant: 'a', executionId: id, status: 'BOUNCED' });
    } finally { await instance.close(); }
  });

  it('accepts the current token on both routes', async () => {
    const o = outbox();
    const instance = await app(o.service);

    const email = await instance.inject({
      method: 'POST',
      url: '/api/v1/internal/outbox/email-broadcast',
      headers: { 'x-service-token': CURRENT },
      payload: emailBody,
    });
    const sms = await instance.inject({
      method: 'POST',
      url: '/api/v1/internal/outbox/sms-broadcast',
      headers: { 'x-service-token': CURRENT },
      payload: smsBody,
    });
    await instance.close();

    expect(email.statusCode).toBe(200);
    expect(sms.statusCode).toBe(200);
    expect(o.emails).toEqual(['dana@client.test']);
    expect(o.sms).toEqual(['+201000000000']);
  });

  it('accepts the previous token on the email broadcast', async () => {
    const o = outbox();
    const instance = await app(o.service);

    const res = await instance.inject({
      method: 'POST',
      url: '/api/v1/internal/outbox/email-broadcast',
      headers: { 'x-service-token': PREVIOUS },
      payload: emailBody,
    });
    await instance.close();

    expect(res.statusCode).toBe(200);
    expect(o.emails).toEqual(['dana@client.test']);
  });

  it('accepts the previous token on the sms broadcast', async () => {
    const o = outbox();
    const instance = await app(o.service);

    const res = await instance.inject({
      method: 'POST',
      url: '/api/v1/internal/outbox/sms-broadcast',
      headers: { 'x-service-token': PREVIOUS },
      payload: smsBody,
    });
    await instance.close();

    expect(res.statusCode).toBe(200);
    expect(o.sms).toEqual(['+201000000000']);
  });

  it('still refuses an absent or wrong token', async () => {
    const o = outbox();
    const instance = await app(o.service);

    const none = await instance.inject({
      method: 'POST',
      url: '/api/v1/internal/outbox/email-broadcast',
      payload: emailBody,
    });
    const wrong = await instance.inject({
      method: 'POST',
      url: '/api/v1/internal/outbox/sms-broadcast',
      headers: { 'x-service-token': 'not-a-token' },
      payload: smsBody,
    });
    await instance.close();

    expect(none.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(o.emails).toEqual([]);
    expect(o.sms).toEqual([]);
  });
});

it('restricts report receipt lookup to the authenticated tenant and rejects ambiguous broadcasts', async () => {
  const test = outbox();
  const server = await app({ ...test.service, reportReceipts: async (tenantId: string, runs: string[]) => [{ tenantId, runs }] });
  const reportRun = 'saved:report:12345';
  const headers = { 'x-service-token': CURRENT, 'x-tenant-id': 'tenant-1' };
  const url = '/api/v1/internal/outbox/report-receipts';
  const payload = { runs: [reportRun] };
  try {
    expect((await server.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    expect((await server.inject({ method: 'POST', url, headers, payload: { ...payload, tenantId: 'other' } })).statusCode).toBe(400);
    const result = await server.inject({ method: 'POST', url, headers, payload });
    expect(result.json().data).toEqual([{ tenantId: 'tenant-1', runs: [reportRun] }]);
    const send = await server.inject({ method: 'POST', url: '/api/v1/internal/outbox/email-broadcast',
      headers, payload: { ...emailBody, tenantId: 'other', reportRun } });
    expect(send.statusCode).toBe(400);
    expect(test.emails).toEqual([]);
  } finally { await server.close(); }
});
