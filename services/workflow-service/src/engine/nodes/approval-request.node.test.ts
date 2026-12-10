// Regression: the APPROVAL_REQUEST node must create a request an approver can
// actually act on.
//
// It used to POST the end-user route (/api/v1/approval/requests) with the mesh
// secret as an Authorization Bearer. That route requires a user JWT, so the call
// was 401'd, the node threw, and every workflow with an approval step failed at
// that step with "Approval service returned 401". No request was created, so
// there was nothing for an approver to see - the step could never be satisfied.
//
// The stand-in below enforces the same rules the real services do: the internal
// route wants x-service-token and rejects an Authorization header; the end-user
// route wants a JWT. It also holds what it was given, so a created request can be
// read back through the list the way an approver's queue reads it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleApprovalRequestNode } from './approval-request.node.js';
import type { ExecutionContext } from '../types.js';

const TENANT = 'tenant-1';
const MESH = 'mesh-secret';
const INTERNAL = '/api/v1/internal/approval/requests';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
let seen: Seen[] = [];
let store: Array<{ id: string; status: string; module: string; recordId: string; data?: unknown }> = [];
let behaviour: 'ok' | 'no-policy' | 'no-id';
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

      // Any Authorization header marks a service caller pretending to be a user.
      // The end-user route requires a JWT, so a service caller always 401s there.
      if (req.headers.authorization) {
        return send(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
      }
      if (req.headers['x-service-token'] !== MESH) {
        return send(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'invalid service token' } });
      }
      if (req.headers['x-tenant-id'] !== TENANT) {
        return send(400, { success: false, error: { code: 'TENANT_REQUIRED' } });
      }
      const path = (req.url ?? '').split('?')[0];
      if (path !== INTERNAL) {
        return send(404, { success: false, error: { code: 'NOT_FOUND' } });
      }
      if (req.method === 'GET') {
        return send(200, { success: true, data: { data: store, total: store.length } });
      }
      if (behaviour === 'no-policy') {
        return send(404, { success: false, error: { code: 'NOT_FOUND', message: 'No matching policy' } });
      }
      if (behaviour === 'no-id') {
        return send(201, { success: true, data: {} });
      }
      const payload = JSON.parse(body || '{}') as {
        module?: string;
        recordId?: string;
        requestedBy?: string;
        data?: unknown;
      };
      const created = {
        id: `req-${store.length + 1}`,
        status: 'PENDING',
        module: payload.module ?? '',
        recordId: payload.recordId ?? '',
        data: payload.data,
      };
      store.push(created);
      return send(201, { success: true, data: created });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function context(): ExecutionContext {
  return {
    tenantId: TENANT,
    executionId: 'exec-1',
    workflowId: 'wf-1',
    triggerPayload: {},
    currentNodeId: 'approval-1',
  };
}

const node = {
  id: 'approval-1',
  type: 'APPROVAL_REQUEST' as const,
  config: { entityType: 'quote', entityId: 'quote-9', requesterId: 'user-1', notes: 'needs sign-off' },
};

let logged: string[] = [];
let errorSpy: { mockRestore: () => void; mock: { calls: unknown[][] } };

beforeEach(async () => {
  seen = [];
  store = [];
  behaviour = 'ok';
  logged = [];
  const port = await startServer();
  process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_SERVICE_TOKEN = MESH;
  errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.map((a) => String(a)).join(' '));
  });
});

afterEach(async () => {
  errorSpy.mockRestore();
  delete process.env.APPROVAL_SERVICE_URL;
  delete process.env.INTERNAL_SERVICE_TOKEN;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listApprovalQueue(): Promise<Array<{ id: string }>> {
  const port = new URL(process.env.APPROVAL_SERVICE_URL as string).port;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `${INTERNAL}?module=quote&recordId=quote-9`,
        method: 'GET',
        headers: { 'x-service-token': MESH, 'x-tenant-id': TENANT },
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
}

describe('APPROVAL_REQUEST node', () => {
  it('creates a request the approver can list, then pauses the workflow on it', async () => {
    const result = await handleApprovalRequestNode(node, context());

    const id = (result.output as { approvalRequestId?: string }).approvalRequestId;
    expect(id, 'the node paused without an approval request id, so nothing can ever approve it').toBeTruthy();
    expect(result.nextNodeId).toBeNull();
    expect(result.pauseUntil).toBeInstanceOf(Date);

    // The request has to be in the queue an approver reads, not just in the
    // response the node received.
    const queue = await listApprovalQueue();
    expect(queue.map((r) => r.id), 'the approval queue cannot see the request the node created').toContain(id);

    // And it must have got there over the internal surface, with the tenant.
    const post = seen.find((call) => call.method === 'POST');
    expect(post?.url.split('?')[0]).toBe(INTERNAL);
    expect(post?.headers['x-service-token']).toBe(MESH);
    expect(post?.headers.authorization).toBeUndefined();
    expect(JSON.parse(post?.body ?? '{}')).toMatchObject({
      module: 'quote',
      recordId: 'quote-9',
      requestedBy: 'user-1',
    });
  });

  it('creates nothing on a dry run, and says what it would have created', async () => {
    // A simulated execution is what the automation-rule /test endpoint runs. Its
    // whole purpose is to show what a rule would do without doing it, so a dry
    // run that files a real approval request leaves an approver a decision that
    // nobody actually asked for.
    const result = await handleApprovalRequestNode(node, { ...context(), simulate: true });

    expect(store, 'a dry run created a real approval request that an approver will be asked to decide').toEqual([]);
    expect(seen.filter((call) => call.method === 'POST')).toEqual([]);
    const output = result.output as { simulated?: boolean; wouldCreate?: { path?: string; body?: { module?: string; recordId?: string } } };
    expect(output.simulated).toBe(true);
    expect(output.wouldCreate?.path).toBe(INTERNAL);
    expect(output.wouldCreate?.body).toMatchObject({ module: 'quote', recordId: 'quote-9' });
    // A dry run must not pause the execution either.
    expect(result.pauseUntil ?? null).toBeNull();
  });

  it('fails the run with a cause and a status, not with the mesh topology', async () => {
    // Nothing listening: the transport error names a host and a port, and that
    // must not be what the failed run tells the person who started it.
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', () => resolve()));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${deadPort}`;

    let thrown: Error | undefined;
    try {
      await handleApprovalRequestNode(node, context());
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown, 'an unreachable approval-service must fail the run').toBeDefined();
    const message = thrown?.message ?? '';
    expect(message).toContain('quote quote-9');
    expect(message).toContain('INTERNAL_SERVICE_UNREACHABLE');
    expect(message).not.toMatch(/127\.0\.0\.1|localhost|:\d{2,5}\b|ECONNREFUSED|at \w+ \(/);

    const detail = logged.join('\n');
    expect(detail, 'the operator log must carry the transport detail').toMatch(/127\.0\.0\.1|ECONNREFUSED/);
    expect(detail).toContain('exec-1');
  });

  it('says no policy matches instead of failing on a bare 404', async () => {
    behaviour = 'no-policy';
    await expect(handleApprovalRequestNode(node, context())).rejects.toThrow(
      /no approval policy matches this request \(INTERNAL_SERVICE_REJECTED, HTTP 404\)/
    );
    expect(store).toEqual([]);
  });

  it('does not pause on an acceptance that names no request', async () => {
    behaviour = 'no-id';
    await expect(handleApprovalRequestNode(node, context())).rejects.toThrow(
      /approval-service accepted the request but returned no request id/
    );
  });
});
