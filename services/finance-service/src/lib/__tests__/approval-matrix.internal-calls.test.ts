// Regression: a matrix step that matched finance's own rule must be created on
// the internal mesh route, and any refusal must throw so the caller blocks the
// submit instead of parking the quote in PENDING_APPROVAL on a null request id.
//
// Unpatched failure text: "expected promise to reject, it resolved with undefined".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const TENANT = 'tenant-1';
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
let seen: Seen[] = [];
let server: http.Server;
let answer: number;

function startServer(): Promise<number> {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers['x-service-token'] !== 'mesh-secret' || req.headers.authorization) {
        return send(401, { success: false, error: { code: 'UNAUTHORIZED' } });
      }
      if (answer === 404) return send(404, { success: false, error: { code: 'NO_APPROVAL_POLICY' } });
      if (answer === 201) return send(201, { success: true, data: { id: 'req-9' } });
      return send(answer, { success: false, error: { code: 'BOOM' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

beforeEach(async () => {
  seen = [];
  answer = 201;
  const port = await startServer();
  process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
});

afterEach(async () => {
  delete process.env.APPROVAL_SERVICE_URL;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const step = {
  ruleId: 'rule-1',
  ruleName: 'Director sign-off over 20%',
  level: 2,
  approverChain: ['DIRECTOR'],
  approverRole: 'DIRECTOR',
};
const metrics = { discountPct: 25, marginPct: 12, amount: 750, currency: 'USD' };

async function create() {
  const mod = await import('../approval-matrix.js');
  return mod.createMatrixApprovalRequest(TENANT, 'quote-1', 'Q-1', 'user-1', step as never, metrics);
}

describe('matrix approval request', () => {
  it('creates on the internal route with the service token and returns the id', async () => {
    await expect(create()).resolves.toBe('req-9');
    expect(seen[0].url.startsWith('/api/v1/internal/approval/requests')).toBe(true);
    expect(seen[0].headers['x-service-token']).toBe('mesh-secret');
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(JSON.parse(seen[0].body).data.ruleName).toBe('Director sign-off over 20%');
  });

  it('throws on 404 even though the discount path treats 404 as no policy', async () => {
    answer = 404;
    await expect(create()).rejects.toMatchObject({ status: 404 });
  });

  it('throws on 500 and on 401 rather than resolving undefined', async () => {
    answer = 500;
    await expect(create()).rejects.toBeInstanceOf(Error);
    answer = 401;
    await expect(create()).rejects.toMatchObject({ status: 401 });
  });
});
