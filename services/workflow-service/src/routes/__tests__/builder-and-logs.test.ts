import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAutomationRulesRoutes } from '../automation-rules.routes.js';
import { registerRunLogRoutes } from '../run-log.routes.js';
import { registerBuilderRoutes } from '../builder.routes.js';

/**
 * Route-level checks for the builder and the readable logs.
 *
 * These run the real route modules on a real Fastify instance (inject, no socket)
 * against a small fake Prisma, so what is verified is the contract the browser
 * actually gets: status codes, content types, the CSP header, permission
 * enforcement, tenant scoping and the text a human reads.
 */

const TENANT = 't1';

const ruleRow = {
  id: 'rule_1',
  tenantId: TENANT,
  name: 'Big deal alert',
  module: 'deal',
  triggerType: 'record_action',
  triggerEvent: 'deal.updated',
  triggerConfig: {},
  conditions: [{ field: 'amount', operator: 'gt', value: 1000 }],
  actions: [{ type: 'SEND_NOTIFICATION', config: { title: 'Heads up' } }],
  isActive: true,
  createdBy: 'u1',
  dateTriggers: [],
};

const runRow = {
  id: 'run_1',
  tenantId: TENANT,
  ruleId: 'rule_1',
  eventId: 'deal.updated:abc',
  status: 'PARTIAL',
  error: 'action[1] refused',
  triggerKind: 'event',
  ranAt: new Date('2026-12-10T07:00:00Z'),
  rule: { name: 'Big deal alert' },
};

const logRows = [
  {
    tenantId: TENANT,
    runKind: 'automation_rule_run',
    runId: 'run_1',
    seq: 1,
    level: 'INFO',
    step: 'start',
    message: 'Run started with 2 actions.',
    data: { eventId: 'deal.updated:abc' },
    createdAt: new Date('2026-12-10T07:00:00.100Z'),
  },
  {
    tenantId: TENANT,
    runKind: 'automation_rule_run',
    runId: 'run_1',
    seq: 2,
    level: 'WARN',
    step: 'action[1]:WEBHOOK',
    message: 'Refused: user rep_1 does not hold integrations:manage.',
    createdAt: new Date('2026-12-10T07:00:00.200Z'),
  },
];

function makePrisma() {
  return {
    automationRule: {
      findFirst: vi.fn(async ({ where }: any) =>
        where.id === ruleRow.id && where.tenantId === TENANT ? ruleRow : null
      ),
      findMany: vi.fn(async () => [ruleRow]),
    },
    automationRuleRun: {
      findFirst: vi.fn(async ({ where }: any) =>
        where.id === runRow.id && where.tenantId === TENANT && (!where.ruleId || where.ruleId === 'rule_1')
          ? runRow
          : null
      ),
      findMany: vi.fn(async () => [runRow]),
    },
    runLogEntry: {
      create: vi.fn(async () => ({})),
      findMany: vi.fn(async ({ where }: any) =>
        where.runId === 'run_1' && where.runKind === 'automation_rule_run' ? logRows : []
      ),
    },
    workflowExecution: { findFirst: vi.fn(async () => null) },
    scheduledAutomationAction: { findFirst: vi.fn(async () => null) },
    escalationInstance: { findFirst: vi.fn(async () => null) },
  };
}

const prisma = makePrisma();
let app: FastifyInstance;
let currentUser: { sub: string; tenantId: string; permissions: string[]; roles: string[] };

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.decorateRequest('user', null, []);
  app.addHook('preValidation', async (request) => {
    (request as unknown as { user: typeof currentUser }).user = currentUser;
  });
  app.setErrorHandler((error: any, _request, reply) => {
    reply
      .code(error.statusCode && error.statusCode >= 400 ? error.statusCode : 500)
      .send({ success: false, error: { code: error.code ?? 'ERROR', message: error.message } });
  });
  await registerAutomationRulesRoutes(app, prisma as never);
  await registerRunLogRoutes(app, prisma as never);
  await registerBuilderRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  currentUser = { sub: 'u1', tenantId: TENANT, permissions: ['workflows:read', 'workflows:create'], roles: ['ADMIN'] };
});

describe('GET /builder', () => {
  it('serves the builder as HTML with a strict CSP', async () => {
    const res = await app.inject({ method: 'GET', url: '/builder' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.body).toContain('Nexus rule builder');
  });

  it('contains the controls a non-developer needs', async () => {
    const body = (await app.inject({ method: 'GET', url: '/builder' })).body;
    for (const id of ['module', 'triggerType', 'triggerEvent', 'cron', 'timezone', 'conditions', 'actions', 'save', 'dryRun', 'runs', 'runLog', 'explain', 'issues']) {
      expect(body).toContain(`id="${id}"`);
    }
    // No third-party assets: everything is inline in this one document.
    expect(body).not.toMatch(/https?:\/\/(?!example\.com)/);
  });

  it('needs no session to load, and reveals no data', async () => {
    currentUser = undefined as never;
    const res = await app.inject({ method: 'GET', url: '/builder' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('Big deal alert');
  });
});

describe('builder helper endpoints', () => {
  it('describes a draft in one sentence', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/automation-rules/describe',
      payload: {
        module: 'deal',
        triggerEvent: 'deal.updated',
        triggerType: 'record_action',
        conditions: [{ field: 'amount', operator: 'gt', value: 10000 }],
        actions: [{ type: 'SEND_NOTIFICATION', config: { title: 'Big deal' } }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.summary).toContain('When a deal is updated, if Amount is greater than 10,000');
  });

  it('reports validation issues with the field to highlight', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/automation-rules/validate',
      payload: { module: 'deal', triggerEvent: 'ticket.created', actions: [] },
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.valid).toBe(false);
    expect(data.issues.map((i: { field: string }) => i.field)).toContain('triggerEvent');
  });

  it('previews the next fire times of a schedule', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/automation-rules/preview-schedule',
      payload: { triggerConfig: { schedule: { cron: '0 9 * * 1-5', timezone: 'Africa/Cairo' } }, count: 2 },
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.valid).toBe(true);
    expect(data.description).toBe('Every weekday at 09:00 (Africa/Cairo)');
    expect(data.nextRuns).toHaveLength(2);
    expect(new Date(data.nextRuns[0]).getTime()).toBeGreaterThan(Date.now());
  });

  it('rejects an invalid cron with the parser message, not a 500', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/automation-rules/preview-schedule',
      payload: { triggerConfig: { schedule: { cron: '0 99 * * *' } } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.valid).toBe(false);
    expect(res.json().data.error).toMatch(/out of range/);
  });
});

describe('readable run logs', () => {
  it('returns the plain-text timeline a person reads', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/runs/automation_rule_run/run_1/log?format=text',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain('Nexus run log');
    expect(res.body).toContain('Name:       Big deal alert');
    expect(res.body).toContain('Status:     PARTIAL');
    expect(res.body).toContain('Run started with 2 actions.');
    expect(res.body).toContain('Refused: user rep_1 does not hold integrations:manage.');
  });

  it('returns the same log as structured entries for a UI', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/runs/automation_rule_run/run_1/log' });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.runKind).toBe('automation_rule_run');
    expect(data.entries).toHaveLength(2);
    expect(data.entries[1].level).toBe('WARN');
  });

  it('404s a run that does not exist in this tenant', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/runs/automation_rule_run/run_other/log' });
    expect(res.statusCode).toBe(404);
  });

  it('rejects an unknown run kind with a 422, not a crash', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/runs/not_a_kind/run_1/log' });
    expect(res.statusCode).toBe(422);
  });

  it('serves a rule run log through the rule-scoped path', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/automation-rules/rule_1/runs/run_1/log',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Run started with 2 actions.');
  });

  it('requires workflows:read', async () => {
    currentUser = { sub: 'u2', tenantId: TENANT, permissions: ['deals:read'], roles: ['SALES_REP'] };
    const res = await app.inject({ method: 'GET', url: '/api/v1/runs/automation_rule_run/run_1/log' });
    expect(res.statusCode).toBe(403);
  });
});
