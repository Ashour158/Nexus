// Regression: filing a recycle-bin row must go to data-service's internal route
// with the mesh credential and the actor's tenant in the header.
//
// Unpatched failure text: the old code posted to /api/v1/recycle with
// `Authorization: Bearer $INTERNAL_SERVICE_TOKEN`, and the stand-in below - like
// the real user route - refuses that with 401:
//   "expected 401 to be 201"  (and, in the archive path, the caller's catch
//   turned it into a success with no bin row)
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
let seen: Seen[] = [];
let server: http.Server;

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
      // The real internal route: service token required, any Authorization
      // header refused, tenant required.
      if (req.headers['x-service-token'] !== 'mesh-secret' || req.headers.authorization) {
        return send(401, { success: false, error: { code: 'UNAUTHORIZED' } });
      }
      if (!req.headers['x-tenant-id']) return send(400, { success: false, error: { code: 'TENANT_REQUIRED' } });
      return send(201, { success: true, data: { id: 'bin-1' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

beforeEach(async () => {
  seen = [];
  const port = await startServer();
  process.env.DATA_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
});

afterEach(async () => {
  delete process.env.DATA_SERVICE_URL;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const input = {
  tenantId: 'tenant-a',
  module: 'accounts',
  recordId: 'acct-1',
  recordSnapshot: { id: 'acct-1', name: 'Nova Retail' },
  deletedBy: 'user-1',
};

describe('fileRecycleItem', () => {
  it('files the row on the internal route, with the tenant in the header and no Bearer', async () => {
    const mod = await import('../internal-services.js');
    await mod.fileRecycleItem(input);
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/api/v1/internal/recycle');
    expect(seen[0].headers['x-service-token']).toBe('mesh-secret');
    expect(seen[0].headers['x-tenant-id']).toBe('tenant-a');
    expect(seen[0].headers.authorization).toBeUndefined();
    const body = JSON.parse(seen[0].body);
    expect(body).toEqual({
      module: 'accounts',
      recordId: 'acct-1',
      recordSnapshot: { id: 'acct-1', name: 'Nova Retail' },
      deletedBy: 'user-1',
    });
    // The tenant travels in the header only; a body copy could disagree with it.
    expect(body.tenantId).toBeUndefined();
  });

  it('surfaces a refusal instead of resolving', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'wrong-secret';
    const mod = await import('../internal-services.js');
    await expect(mod.fileRecycleItem(input)).rejects.toMatchObject({ status: 401 });
  });
});
