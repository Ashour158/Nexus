import { describe, it, expect } from 'vitest';
import { findForbiddenBodyKey, registerBodyGuards } from '../input-guard.js';

/** Minimal stand-in for a Fastify instance: capture the hook, then call it. */
function harness(oauthTokenForm = false) {
  let hook: ((request: any, reply: any) => unknown) | undefined;
  const app = {
    addHook: (_name: 'preValidation', fn: (request: any, reply: any) => unknown) => {
      hook = fn;
    },
  };
  registerBodyGuards(app as never, { oauthTokenForm });
  const reply = (() => {
    const sent: { code?: number; body?: any } = {};
    const api = {
      code(status: number) {
        sent.code = status;
        return api;
      },
      send(body: any) {
        sent.body = body;
        return sent;
      },
    };
    return { api, sent };
  })();
  return {
    async call(request: Record<string, unknown>) {
      return hook!(
        { method: 'POST', url: '/api/v1/contacts', headers: { 'content-type': 'application/json' }, id: 'req-1', ...request },
        reply.api
      );
    },
    sent: reply.sent,
  };
}

describe('findForbiddenBodyKey', () => {
  it('finds a top-level __proto__ key', () => {
    const body = JSON.parse('{"__proto__":{"admin":true}}');
    expect(findForbiddenBodyKey(body)).toBe('__proto__');
  });

  it('finds a nested constructor/prototype key', () => {
    const body = JSON.parse('{"a":{"b":{"prototype":{"x":1}}}}');
    expect(findForbiddenBodyKey(body)).toBe('a.b.prototype');
  });

  it('finds a key inside an array element', () => {
    const body = JSON.parse('{"rows":[{"constructor":{}}]}');
    expect(findForbiddenBodyKey(body)).toBe('rows[0].constructor');
  });

  it('allows ordinary bodies', () => {
    expect(findForbiddenBodyKey({ firstName: 'A', nested: { constructorId: 'x' } })).toBeNull();
    expect(findForbiddenBodyKey(null)).toBeNull();
    expect(findForbiddenBodyKey('string')).toBeNull();
  });

  it('does not recurse forever on a deep body', () => {
    let deep: any = { leaf: 1 };
    for (let i = 0; i < 200; i += 1) deep = { child: deep };
    expect(() => findForbiddenBodyKey(deep)).not.toThrow();
  });
});

describe('registerBodyGuards', () => {
  it('rejects a prototype-pollution payload with 400', async () => {
    const h = harness();
    await h.call({ body: JSON.parse('{"__proto__":{"isAdmin":true}}') });
    expect(h.sent.code).toBe(400);
    expect(h.sent.body.error.code).toBe('INVALID_BODY_KEY');
  });

  it('rejects a form-encoded body with 415', async () => {
    const h = harness();
    await h.call({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: { a: '1' } });
    expect(h.sent.code).toBe(415);
  });

  it('allows OAuth forms only on the integration token endpoint and retains unsafe-key checks', async () => {
    const form = { method: 'POST', url: '/api/v1/ext/v1/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: { grant_type: 'client_credentials' } };
    for (const [enabled, request, status] of [
      [false, form, 415],
      [true, form, undefined],
      [true, { ...form, url: form.url + '/other' }, 415],
      [true, { ...form, body: JSON.parse('{"constructor":true}') }, 400],
    ] as const) {
      const h = harness(enabled);
      await h.call(request);
      expect(h.sent.code).toBe(status);
    }
  });

  it('lets a clean JSON body through', async () => {
    const h = harness();
    await h.call({ body: { firstName: 'Ada', email: 'ada@example.com' } });
    expect(h.sent.code).toBeUndefined();
  });

  it('ignores reads and infra paths', async () => {
    const h = harness();
    await h.call({ method: 'GET', body: JSON.parse('{"__proto__":{}}') });
    expect(h.sent.code).toBeUndefined();
    await h.call({ url: '/health', body: JSON.parse('{"__proto__":{}}') });
    expect(h.sent.code).toBeUndefined();
  });
});
