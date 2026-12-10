// Regression: a discount request must end up with an approval request that an
// approver can act on.
//
// It used to POST the end-user route /api/v1/approval/requests with the mesh
// secret as a Bearer. That route requires a user JWT, so the call was 401'd and
// `if (!res.ok) return undefined` stored the discount request with no approval
// behind it: submitted, and nothing for anyone to approve.
//
// Unpatched failure text:
//   expected undefined to be 'req-1'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApprovalRequest } from '../discount-requests.service.js';

const INTERNAL = '/api/v1/internal/approval/requests';
let seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
let behaviour: 'ok' | 'no-id' | 'reject';
let server: http.Server;

function startServer(): Promise<number> {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      // A service caller pretending to be a user is refused, exactly as the real
      // end-user route refuses it.
      if (req.headers.authorization) return send(401, { success: false, error: { code: 'UNAUTHORIZED' } });
      if (req.headers['x-service-token'] !== 'mesh-secret') return send(401, { success: false, error: { code: 'UNAUTHORIZED' } });
      if ((req.url ?? '').split('?')[0] !== INTERNAL) return send(404, { success: false, error: { code: 'NOT_FOUND' } });
      if (behaviour === 'reject') return send(403, { success: false, error: { code: 'FORBIDDEN' } });
      if (behaviour === 'no-id') return send(201, { success: true, data: {} });
      return send(201, { success: true, data: { id: 'req-1', status: 'PENDING' } });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

const input = {
  tenantId: 'tenant-1',
  discountRequestId: 'drq-1',
  quoteId: 'quote-1',
  requestedById: 'user-1',
  data: { requestedDiscountPercent: 30 },
};

let logged: string[] = [];

beforeEach(async () => {
  seen = [];
  logged = [];
  behaviour = 'ok';
  const port = await startServer();
  process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.map((a) => String(a)).join(' '));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.APPROVAL_SERVICE_URL;
  delete process.env.INTERNAL_SERVICE_TOKEN;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('discount request approval', () => {
  it('opens the approval on the internal surface and returns its id', async () => {
    const id = await createApprovalRequest(input);
    expect(id, 'the discount request was stored with no approval behind it').toBe('req-1');
    expect(seen).toHaveLength(1);
    expect(seen[0].url.split('?')[0]).toBe(INTERNAL);
    expect(seen[0].headers['x-service-token']).toBe('mesh-secret');
    expect(seen[0].headers['x-tenant-id']).toBe('tenant-1');
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it('says so at error when the approval cannot be created, instead of failing quiet', async () => {
    behaviour = 'reject';
    const id = await createApprovalRequest(input);
    expect(id).toBeUndefined();
    const text = logged.join('\n');
    expect(text).toContain('drq-1');
    expect(text).toContain('quote-1');
    expect(text).toMatch(/INTERNAL_SERVICE_REJECTED|403/);
  });

  it('treats an acceptance without an id as no approval at all', async () => {
    behaviour = 'no-id';
    const id = await createApprovalRequest(input);
    expect(id).toBeUndefined();
    expect(logged.join('\n')).toContain('no request id');
  });
});
