// Regression: the discount gate must talk to the internal mesh route with the
// service token, and it must never read a refusal as "no approval needed".
//
// Unpatched failure text (see report):
//   refusing service  -> "expected undefined to be defined"  (requestId dropped)
//   no-policy 404     -> "expected true to be false"          (blocked forever)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { checkDiscountApproval } from '../discount-approval.js';
import type { AddressInfo } from 'node:net';

const TENANT = 'tenant-1';
const QUOTE = 'quote-1';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
let seen: Seen[] = [];
let server: http.Server;
let behaviour: 'ok' | 'refuse' | 'no-policy' | 'broken-id' | 'stateful';
/** Requests the stand-in actually holds, so a POST can be read back through the list. */
let store: Array<{ id: string; status: string; module: string; recordId: string }> = [];

/** Stand-in for approval-service's internal surface: it enforces the production rule. */
function startServer(port = 0): Promise<number> {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      // The internal route is fail-closed on the service token and rejects any
      // end-user Authorization header, exactly like the real one.
      if (req.headers['x-service-token'] !== 'mesh-secret' || req.headers.authorization) {
        return send(401, { success: false, error: { code: 'UNAUTHORIZED' } });
      }
      if (req.headers['x-tenant-id'] !== TENANT) return send(400, { success: false, error: { code: 'TENANT_REQUIRED' } });
      if (behaviour === 'refuse') return send(403, { success: false, error: { code: 'FORBIDDEN' } });
      // Only the POST can answer "no policy": listing existing requests is a
      // plain read and always succeeds (empty when there are none).
      if (behaviour === 'no-policy' && req.method === 'POST') {
        return send(404, { success: false, error: { code: 'NO_APPROVAL_POLICY' } });
      }
      if (behaviour === 'broken-id') return send(201, { success: true, data: {} });
      if (behaviour === 'stateful') {
        if (req.method === 'GET') return send(200, { success: true, data: { data: store, total: store.length } });
        const payload = JSON.parse(body || '{}') as { module?: string; recordId?: string };
        const created = { id: `req-${store.length + 1}`, status: 'PENDING', module: payload.module ?? '', recordId: payload.recordId ?? '' };
        store.push(created);
        return send(201, { success: true, data: created });
      }
      if (req.method === 'GET') return send(200, { success: true, data: { data: [], total: 0 } });
      return send(201, { success: true, data: { id: 'req-1', status: 'PENDING' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

let warn: { mockRestore: () => void; mock: { calls: unknown[][] } };

beforeEach(async () => {
  seen = [];
  store = [];
  behaviour = 'ok';
  const port = await startServer();
  process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  warn.mockRestore();
  delete process.env.APPROVAL_SERVICE_URL;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function gate() {
  // (prisma, tenantId, quoteId, subtotal, discountAmount, requesterId, quoteReference, reasonCode)
  return checkDiscountApproval(
    {} as never,
    TENANT,
    QUOTE,
    1000,
    300,
    'user-1',
    'Q-1',
    'COMPETITOR'
  );
}

describe('discount approval gate', () => {
  it('creates the request on the internal route with the service token and no Authorization header', async () => {
    const result = await gate();
    expect(result.required).toBe(true);
    expect(result.requestId).toBe('req-1');
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const call of seen) {
      expect(call.url.startsWith('/api/v1/internal/approval/requests')).toBe(true);
      expect(call.headers['x-service-token']).toBe('mesh-secret');
      expect(call.headers.authorization).toBeUndefined();
    }
  });

  it('blocks with a reason when approval-service refuses, instead of handing back a phantom id', async () => {
    behaviour = 'refuse';
    const result = await gate();
    expect(result.required).toBe(true);
    expect(result.requestId).toBeUndefined();
    expect(result.blockedReason).toContain('403');
    expect(result.noPolicyConfigured).toBeUndefined();
  });

  it('proceeds and logs when the tenant has no approval policy (404)', async () => {
    behaviour = 'no-policy';
    const result = await gate();
    expect(result.required).toBe(false);
    expect(result.noPolicyConfigured).toBe(true);
    expect(result.requestId).toBeUndefined();
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('no approval policy configured');
  });

  it('treats an acceptance without an id as blocked, not as an approval that exists', async () => {
    behaviour = 'broken-id';
    const result = await gate();
    expect(result.required).toBe(true);
    expect(result.requestId).toBeUndefined();
    expect(result.blockedReason).toBeDefined();
  });

  it('creates a request that the approver can then list', async () => {
    // The point of the gate is that somebody can approve the discount. A request
    // id handed back to the quote screen is worth nothing if the approval queue
    // cannot see the request, so this drives both calls against one service that
    // holds what it was given: create through the gate, then read the queue the
    // way an approver's screen reads it.
    behaviour = 'stateful';
    const result = await gate();
    // Unpatched, the gate's own read is 401'd and it hands the quote back with no
    // request id and a blocked reason - so nothing was ever created to list.
    expect(result.blockedReason).toBeUndefined();
    expect(result.requestId, 'the discount gate returned no request id, so there is nothing for an approver to act on').toBeTruthy();
    const port = new URL(process.env.APPROVAL_SERVICE_URL as string).port;
    const listed = await new Promise<Array<{ id: string }>>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/v1/internal/approval/requests?module=quote&recordId=' + QUOTE,
          method: 'GET',
          headers: { 'x-service-token': 'mesh-secret', 'x-tenant-id': TENANT },
        },
        (res) => {
          let out = '';
          res.on('data', (c) => (out += c));
          res.on('end', () => {
            try {
              resolve((JSON.parse(out) as { data?: { data?: Array<{ id: string }> } }).data?.data ?? []);
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(listed.map((r) => r.id), 'the approval queue cannot see the request the gate reported').toContain(result.requestId);
  });
});
