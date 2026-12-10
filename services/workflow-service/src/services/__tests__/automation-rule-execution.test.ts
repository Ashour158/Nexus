import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutomationRulesService } from '../automation-rules.service.js';

/**
 * These tests exercise the real rule-execution path (no HTTP server): the same
 * `executeRule` / `runScheduledFiring` the Kafka consumer and the scheduler call,
 * against an in-memory Prisma stand-in. What they pin down is the behaviour the
 * blueprint asks for:
 *   - an action the actor may not perform is refused BEFORE any effect;
 *   - every run leaves a readable log;
 *   - a scheduled rule fires once per occurrence and refuses a stale re-fire;
 *   - a tenant's rule cannot be fired through another tenant's id.
 */

type Row = Record<string, any>;

function makePrisma(state: {
  rules?: Row[];
  runs?: Row[];
  log?: Row[];
}) {
  const rules = state.rules ?? [];
  const runs = state.runs ?? [];
  const log = state.log ?? [];

  const prisma: Record<string, any> = {
    automationRule: {
      findFirst: vi.fn(async ({ where }: any) =>
        rules.find((r) => r.id === where.id && (where.tenantId === undefined || r.tenantId === where.tenantId)) ?? null
      ),
      findMany: vi.fn(async () => rules),
      // Prisma's update throws when the row is missing; the fake creates instead so
      // a test can drive executeRule without seeding every row it finalises.
      update: vi.fn(async ({ where, data }: any) => {
        const row = rules.find((r) => r.id === where.id);
        if (row) {
          Object.assign(row, data);
          return row;
        }
        const created = { id: where.id, ...data };
        rules.push(created);
        return created;
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    automationRuleRun: {
      findUnique: vi.fn(async ({ where }: any) =>
        runs.find(
          (r) => r.ruleId === where.ruleId_eventId.ruleId && r.eventId === where.ruleId_eventId.eventId
        ) ?? null
      ),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `run_${runs.length + 1}`, ...data };
        runs.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = runs.find((r) => r.id === where.id);
        if (row) {
          Object.assign(row, data);
          return row;
        }
        const created = { id: where.id, ...data };
        runs.push(created);
        return created;
      }),
      upsert: vi.fn(async ({ create }: any) => {
        const row = { id: `run_${runs.length + 1}`, ...create };
        runs.push(row);
        return row;
      }),
    },
    runLogEntry: {
      create: vi.fn(async ({ data }: any) => {
        log.push(data);
        return data;
      }),
      findMany: vi.fn(async () => log),
    },
    scheduledAutomationAction: { upsert: vi.fn(async () => ({})) },
  };
  // Assigned after the object exists so the fake can hand itself to a
  // transactional callback (which is what Prisma's $transaction does).
  prisma.$transaction = vi.fn(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prisma)));
  return prisma;
}

function makeProducer() {
  return { publish: vi.fn(async () => undefined) } as never as { publish: ReturnType<typeof vi.fn> };
}

const baseRule = (over: Row = {}) => ({
  id: 'rule_1',
  tenantId: 't1',
  name: 'Big deal alert',
  module: 'deal',
  triggerType: 'record_action',
  triggerEvent: 'deal.updated',
  triggerConfig: {},
  conditions: [],
  actions: [],
  scheduledActions: [],
  isActive: true,
  ...over,
});

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok', { status: 200 }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('executeRule — authorization', () => {
  it('runs a notification for the platform principal and logs every step', async () => {
    const prisma = makePrisma({});
    const producer = makeProducer();
    const svc = createAutomationRulesService(prisma as never, producer as never);

    const outcome = await svc.executeRule(
      'rule_1',
      'run_1',
      't1',
      'evt_1',
      [{ type: 'SEND_NOTIFICATION', config: { title: 'Heads up' } }],
      { ownerId: 'u1', id: 'd1' },
      0,
      'evt_1',
      undefined,
      'deal'
    );

    expect(outcome).toEqual({ status: 'SUCCESS', hadTransientFailure: false });
    expect(producer.publish).toHaveBeenCalledTimes(1);

    const steps = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    expect(steps.map((s: any) => s.step)).toEqual(['start', 'action[0]:SEND_NOTIFICATION', 'finish']);
    expect(steps[0].message).toMatch(/1 action/);
    expect(steps[2].message).toMatch(/Run finished: SUCCESS/);
    expect(steps.every((s: any) => s.runKind === 'automation_rule_run' && s.runId === 'run_1')).toBe(true);
  });

  it('refuses an action the actor may not perform, before any effect', async () => {
    const prisma = makePrisma({});
    const producer = makeProducer();
    const svc = createAutomationRulesService(prisma as never, producer as never);

    const outcome = await svc.executeRule(
      'rule_1',
      'run_1',
      't1',
      'evt_1',
      [{ type: 'WEBHOOK', config: { url: 'https://example.com/hook' } }],
      { id: 'd1' },
      0,
      'evt_1',
      { kind: 'user', userId: 'rep_1', permissions: ['deals:read'] },
      'deal'
    );

    expect(outcome.status).toBe('FAILED');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(producer.publish).not.toHaveBeenCalled();

    const entries = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    const refusal = entries.find((e: any) => e.step === 'action[0]:WEBHOOK');
    expect(refusal.level).toBe('WARN');
    expect(refusal.message).toMatch(/does not hold integrations:manage/);
  });

  it('allows the same action for an actor who holds the permission', async () => {
    const prisma = makePrisma({});
    const svc = createAutomationRulesService(prisma as never, makeProducer() as never);

    const outcome = await svc.executeRule(
      'rule_1',
      'run_1',
      't1',
      'evt_1',
      [{ type: 'WEBHOOK', config: { url: 'https://example.com/hook' } }],
      { id: 'd1' },
      0,
      'evt_1',
      { kind: 'user', userId: 'ops_1', permissions: ['integrations:manage'] },
      'deal'
    );

    expect(outcome.status).toBe('SUCCESS');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('classifies a 5xx as transient and a 4xx as permanent', async () => {
    const server = makePrisma({});
    const svc5 = createAutomationRulesService(server as never, makeProducer() as never);
    // Every attempt fails: the action is retried by the resilience wrapper, so a
    // one-shot mock would let the retry "succeed" and hide the classification.
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async () => new Response('boom', { status: 503 }) as never
    );
    const transient = await svc5.executeRule('rule_1', 'run_1', 't1', 'evt_1', [
      { type: 'WEBHOOK', config: { url: 'https://example.com/hook' } },
    ], { id: 'd1' });
    expect(transient.hadTransientFailure).toBe(true);
    expect(transient.status).toBe('FAILED');

    const client = makePrisma({});
    const svc4 = createAutomationRulesService(client as never, makeProducer() as never);
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async () => new Response('nope', { status: 400 }) as never
    );
    const permanent = await svc4.executeRule('rule_1', 'run_1', 't1', 'evt_1', [
      { type: 'WEBHOOK', config: { url: 'https://example.com/hook' } },
    ], { id: 'd1' });
    expect(permanent.hadTransientFailure).toBe(false);
    expect(permanent.status).toBe('FAILED');
  });

  it('refuses to run when the payload claims another tenant', async () => {
    const prisma = makePrisma({});
    const producer = makeProducer();
    const svc = createAutomationRulesService(prisma as never, producer as never);

    await expect(
      svc.executeRule('rule_1', 'run_1', 't1', 'evt_1', [{ type: 'SEND_NOTIFICATION', config: {} }], {
        tenantId: 't2',
        ownerId: 'u1',
      })
    ).rejects.toThrow(/Tenant boundary violation/);
    expect(producer.publish).not.toHaveBeenCalled();
  });

  it('records an unsupported action as a permanent error without running it', async () => {
    const prisma = makePrisma({});
    const svc = createAutomationRulesService(prisma as never, makeProducer() as never);
    const outcome = await svc.executeRule('rule_1', 'run_1', 't1', 'evt_1', [
      { type: 'SEND_NOTIFICATION', config: {} },
      { type: 'DROP_TABLE', config: {} },
    ], { ownerId: 'u1' });
    expect(outcome.status).toBe('PARTIAL');
    expect(outcome.hadTransientFailure).toBe(false);
    const entries = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    expect(entries.some((e: any) => e.step === 'action[1]:DROP_TABLE' && e.level === 'ERROR')).toBe(true);
  });
});

describe('runScheduledFiring', () => {
  const scheduledAt = new Date('2026-12-10T07:00:00Z');

  it('fires a schedule rule once and logs it', async () => {
    const prisma = makePrisma({
      rules: [baseRule({ triggerType: 'schedule', actions: [{ type: 'SEND_NOTIFICATION', config: {} }] })],
    });
    const producer = makeProducer();
    const svc = createAutomationRulesService(prisma as never, producer as never);

    const result = await svc.runScheduledFiring('t1', 'rule_1', scheduledAt);
    expect(result).toMatchObject({ fired: true, status: 'SUCCESS' });

    const run = prisma.automationRuleRun.create.mock.calls[0][0].data;
    expect(run.triggerKind).toBe('schedule');
    expect(run.eventId).toBe(`schedule:rule_1:${scheduledAt.toISOString()}`);

    const entries = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    expect(entries[0].step).toBe('start');
    expect(entries[0].data.scheduledAt ?? entries[0].data.eventId).toBeTruthy();
  });

  it('refuses to fire the same occurrence twice', async () => {
    const prisma = makePrisma({
      rules: [baseRule({ triggerType: 'schedule', actions: [{ type: 'SEND_NOTIFICATION', config: {} }] })],
      runs: [
        {
          id: 'run_1',
          tenantId: 't1',
          ruleId: 'rule_1',
          eventId: `schedule:rule_1:${scheduledAt.toISOString()}`,
          status: 'SUCCESS',
        },
      ],
    });
    const svc = createAutomationRulesService(prisma as never, makeProducer() as never);
    const result = await svc.runScheduledFiring('t1', 'rule_1', scheduledAt);
    expect(result).toMatchObject({ fired: false, reason: 'already_ran' });
    expect(prisma.automationRuleRun.create).not.toHaveBeenCalled();
  });

  it('does not fire a rule belonging to another tenant', async () => {
    const prisma = makePrisma({ rules: [baseRule({ tenantId: 't2', triggerType: 'schedule' })] });
    const svc = createAutomationRulesService(prisma as never, makeProducer() as never);
    const result = await svc.runScheduledFiring('t1', 'rule_1', scheduledAt);
    expect(result).toMatchObject({ fired: false, reason: 'rule_not_found' });
  });

  it('does not fire a paused rule', async () => {
    const prisma = makePrisma({ rules: [baseRule({ triggerType: 'schedule', isActive: false })] });
    const svc = createAutomationRulesService(prisma as never, makeProducer() as never);
    const result = await svc.runScheduledFiring('t1', 'rule_1', scheduledAt);
    expect(result).toMatchObject({ fired: false, reason: 'rule_inactive' });
  });

  it('skips a scheduled rule that carries conditions, and says why in the log', async () => {
    const prisma = makePrisma({
      rules: [
        baseRule({
          triggerType: 'schedule',
          conditions: [{ field: 'amount', operator: 'gt', value: 10 }],
          actions: [{ type: 'SEND_NOTIFICATION', config: {} }],
        }),
      ],
    });
    const producer = makeProducer();
    const svc = createAutomationRulesService(prisma as never, producer as never);

    const result = await svc.runScheduledFiring('t1', 'rule_1', scheduledAt);
    expect(result).toMatchObject({ fired: false, status: 'SKIPPED' });
    expect(producer.publish).not.toHaveBeenCalled();

    const entries = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    expect(entries[0].level).toBe('WARN');
    expect(entries[0].message).toMatch(/cannot evaluate record conditions/);
    expect(prisma.automationRuleRun.update.mock.calls[0][0].data).toMatchObject({ status: 'SKIPPED' });
  });
});

describe('handleEvent', () => {
  it('logs a loop-guard skip instead of running the rule', async () => {
    const prisma = makePrisma({ rules: [baseRule({ actions: [{ type: 'SEND_NOTIFICATION', config: {} }] })] });
    const producer = makeProducer();
    const svc = createAutomationRulesService(prisma as never, producer as never);

    await svc.handleEvent({
      tenantId: 't1',
      module: 'deal',
      triggerEvent: 'deal.updated',
      eventId: 'evt_1',
      payload: { ownerId: 'u1' },
      causationDepth: 99,
      rootEventId: 'evt_0',
    });

    // The guard emits its own observability signal, but no action was delivered.
    const published = producer.publish.mock.calls.map((c: any) => c[1].type);
    expect(published).toContain('automation.loop_guard.tripped');
    expect(published).not.toContain('notification.requested');
    const entries = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    const guard = entries.find((e: any) => e.step === 'loop_guard');
    expect(guard.level).toBe('WARN');
    expect(guard.message).toMatch(/stops a rule from re-triggering itself/);
  });

  it('logs the per-condition outcome when a rule fires', async () => {
    const prisma = makePrisma({
      rules: [
        baseRule({
          conditions: [{ field: 'amount', operator: 'gt', value: 1000 }],
          actions: [{ type: 'SEND_NOTIFICATION', config: {} }],
        }),
      ],
    });
    const svc = createAutomationRulesService(prisma as never, makeProducer() as never);

    await svc.handleEvent({
      tenantId: 't1',
      module: 'deal',
      triggerEvent: 'deal.updated',
      eventId: 'evt_1',
      payload: { ownerId: 'u1', amount: 5000 },
    });

    const entries = prisma.runLogEntry.create.mock.calls.map((c: any) => c[0].data);
    const conditions = entries.find((e: any) => e.step === 'conditions');
    expect(conditions.message).toBe('Matched all 1 condition.');
    expect(conditions.data.conditions[0]).toMatchObject({ field: 'amount', matched: true });
  });
});
