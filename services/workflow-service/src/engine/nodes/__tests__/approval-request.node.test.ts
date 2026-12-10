import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { handleApprovalRequestNode } from '../approval-request.node.js';
import type { ExecutionContext, WorkflowNode } from '../../types.js';

/**
 * The APPROVAL_REQUEST node used to POST to approval-service's end-user route
 * with `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}`. That credential is a
 * shared mesh secret, not a JWT, so the request was answered 401 and every
 * workflow that needed a sign-off failed its run — the step went to FAILED and
 * nothing reached an approver.
 *
 * The stub below enforces the same rule production does: a non-internal path
 * requires a real JWT, `/api/v1/internal/approval/requests` requires
 * `x-service-token`. The success case fails against the old code because the
 * request never lands.
 */

const SERVICE_TOKEN = 'mesh-secret-for-tests';
const TENANT = 'tenant-alpha';

interface ApprovalRow {
  id: string;
  tenantId: string;
  module: string;
  recordId: string;
  requestedBy: string;
  data: Record<string, unknown>;
}

let app: FastifyInstance;
let baseUrl: string;
let rows: ApprovalRow[];
let seen: Array<{ method: string; url: string; headers: Record<string, unknown> }>;

function buildStub() {
  const stub = Fastify({ logger: false });

  stub.addHook('preHandler', async (request) => {
    seen.push({ method: request.method, url: request.url, headers: request.headers as Record<string, unknown> });
  });
  stub.addHook('preHandler', async (request, reply) => {
    if (request.url.split('?')[0].startsWith('/api/v1/internal/')) return;
    return reply.code(401).send({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', requestId: request.id },
    });
  });

  stub.post('/api/v1/internal/approval/requests', async (request, reply) => {
    if (request.headers['x-service-token'] !== SERVICE_TOKEN) {
      return reply.code(401).send({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Valid x-service-token required', requestId: request.id },
      });
    }
    const body = request.body as {
      module: string;
      recordId: string;
      requestedBy: string;
      data?: Record<string, unknown>;
    };
    const row: ApprovalRow = {
      id: `req_${rows.length + 1}`,
      tenantId: String(request.headers['x-tenant-id']),
      module: body.module,
      recordId: body.recordId,
      requestedBy: body.requestedBy,
      data: body.data ?? {},
    };
    rows.push(row);
    return reply.code(201).send({ success: true, data: row });
  });

  return stub;
}

function context(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    tenantId: TENANT,
    executionId: 'exec_1',
    workflowId: 'wf_1',
    triggerPayload: {},
    ...overrides,
  } as ExecutionContext;
}

function node(config: Record<string, unknown>): WorkflowNode {
  return { id: 'node_approval', type: 'APPROVAL_REQUEST', config };
}

beforeAll(async () => {
  app = buildStub();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('stub did not bind a port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  rows = [];
  seen = [];
  process.env.APPROVAL_SERVICE_URL = baseUrl;
  process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
});

afterEach(() => {
  delete process.env.APPROVAL_SERVICE_URL;
  delete process.env.INTERNAL_SERVICE_TOKEN;
});

describe('APPROVAL_REQUEST node', () => {
  it('opens the approval through the internal route and pauses the run', async () => {
    const result = await handleApprovalRequestNode(
      node({
        entityType: 'deal',
        entityId: 'deal_1',
        requesterId: 'user-rep',
        notes: '30% discount',
      }),
      context()
    );

    expect(result.nextNodeId).toBeNull();
    expect(result.pauseUntil).toBeInstanceOf(Date);
    expect((result.output as { approvalRequestId?: string }).approvalRequestId).toBe('req_1');

    // The approver-facing assertion: a pending request exists for this record.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: TENANT,
      module: 'deal',
      recordId: 'deal_1',
      requestedBy: 'user-rep',
    });
    expect(rows[0].data).toMatchObject({
      workflowExecutionId: 'exec_1',
      workflowId: 'wf_1',
      reason: 'WORKFLOW_APPROVAL',
    });

    const post = seen.find((c) => c.method === 'POST');
    expect(post?.url).toBe('/api/v1/internal/approval/requests');
    expect(post?.headers['x-service-token']).toBe(SERVICE_TOKEN);
    expect(post?.headers.authorization).toBeUndefined();
  });

  it('fails the run with a readable reason when approval-service rejects the call', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'a-different-token';

    await expect(
      handleApprovalRequestNode(
        node({ entityType: 'deal', entityId: 'deal_2', requesterId: 'user-rep' }),
        context()
      )
    ).rejects.toThrow(/Approval request could not be created/);
    expect(rows).toHaveLength(0);
  });

  it('refuses to raise an approval that names no requester', async () => {
    await expect(
      handleApprovalRequestNode(node({ entityType: 'deal', entityId: 'deal_3' }), context())
    ).rejects.toThrow(/requesterId/);
    expect(seen).toHaveLength(0);
  });
});
