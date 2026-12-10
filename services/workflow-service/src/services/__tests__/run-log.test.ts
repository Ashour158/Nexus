import { describe, expect, it, vi } from 'vitest';
import {
  buildHeader,
  createRunLog,
  redact,
  redactValue,
  renderRunLogText,
  type RunLogEntryRow,
} from '../run-log.js';

function makeStore() {
  const rows: Array<Record<string, unknown>> = [];
  return {
    rows,
    runLogEntry: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rows.push({ ...data, id: `row_${rows.length + 1}`, createdAt: new Date('2026-12-10T07:00:00Z') });
        return data;
      }),
      findMany: vi.fn(async () => rows as unknown as RunLogEntryRow[]),
    },
  };
}

describe('redaction', () => {
  it('redacts values whose key looks like a secret', () => {
    const out = redact({
      authorization: 'Bearer abc123',
      'x-service-token': 'tok',
      apiKey: 'k',
      password: 'hunter2',
      cardNumber: '4242424242424242',
      safe: 'keep me',
    }) as Record<string, unknown>;
    expect(out.authorization).toBe('***redacted***');
    expect(out['x-service-token']).toBe('***redacted***');
    expect(out.apiKey).toBe('***redacted***');
    expect(out.password).toBe('***redacted***');
    expect(out.cardNumber).toBe('***redacted***');
    expect(out.safe).toBe('keep me');
  });

  it('redacts nested secrets at any depth', () => {
    const out = redact({ request: { headers: { Authorization: 'Bearer x' } } }) as never as {
      request: { headers: { Authorization: string } };
    };
    expect(out.request.headers.Authorization).toBe('***redacted***');
  });

  it('truncates long strings and keeps the original length visible', () => {
    const long = 'a'.repeat(900);
    const out = redactValue(long) as string;
    expect(out.length).toBeLessThan(520);
    expect(out).toMatch(/900 chars/);
  });

  it('clips long arrays and deep objects instead of storing everything', () => {
    const out = redactValue({ list: Array.from({ length: 40 }, (_, i) => i) }) as { list: unknown[] };
    expect(out.list).toHaveLength(26); // 25 + the "more" marker
    expect(String(out.list[25])).toMatch(/15 more/);

    let deep: Record<string, unknown> = { end: 'value' };
    for (let i = 0; i < 8; i++) deep = { nested: deep };
    expect(JSON.stringify(redactValue(deep))).toContain('nested object omitted');
  });

  it('leaves primitives and dates usable', () => {
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBeNull();
    expect(redactValue(new Date('2026-12-10T00:00:00Z'))).toBe('2026-12-10T00:00:00.000Z');
  });
});

describe('createRunLog', () => {
  it('writes entries with an increasing sequence per run', async () => {
    const store = makeStore();
    const log = createRunLog(store);
    await log.write({ tenantId: 't1', runKind: 'automation_rule_run', runId: 'run_1', step: 'start', message: 'one' });
    await log.write({ tenantId: 't1', runKind: 'automation_rule_run', runId: 'run_1', step: 'finish', message: 'two' });
    await log.write({ tenantId: 't1', runKind: 'automation_rule_run', runId: 'run_2', step: 'start', message: 'other run' });
    expect(store.rows.map((r) => r.seq)).toEqual([1, 2, 1]);
  });

  it('redacts the data payload on write', async () => {
    const store = makeStore();
    const log = createRunLog(store);
    await log.write({
      tenantId: 't1',
      runKind: 'automation_rule_run',
      runId: 'run_1',
      step: 'action[0]:WEBHOOK',
      message: 'Action completed.',
      data: { headers: { authorization: 'Bearer secret' } },
    });
    expect(JSON.stringify(store.rows[0].data)).toContain('***redacted***');
    expect(JSON.stringify(store.rows[0].data)).not.toContain('Bearer secret');
  });

  it('never throws when the store fails', async () => {
    const warn = vi.fn();
    const log = createRunLog(
      { runLogEntry: { create: vi.fn(async () => { throw new Error('db down'); }) } },
      { logger: { warn } }
    );
    await expect(
      log.write({ tenantId: 't1', runKind: 'automation_rule_run', runId: 'r', step: 'start', message: 'x' })
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('treats a store without the runLogEntry model as empty rather than crashing', async () => {
    const log = createRunLog({ runLogEntry: { create: vi.fn(async () => undefined) } });
    await expect(log.read('automation_rule_run', 'r')).resolves.toEqual([]);
  });

  it('clamps the read limit', async () => {
    const store = makeStore();
    const log = createRunLog(store);
    await log.read('automation_rule_run', 'r', 99_999);
    expect((store.runLogEntry.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ take: 2000 });
  });
});

describe('renderRunLogText', () => {
  const header = buildHeader({
    runKind: 'automation_rule_run',
    runId: 'run_1',
    tenantId: 't1',
    title: 'Big deal alert',
    status: 'PARTIAL',
    trigger: 'deal.updated',
    startedAt: new Date('2026-12-10T07:00:00Z'),
    finishedAt: new Date('2026-12-10T07:00:02Z'),
  });

  const entries: RunLogEntryRow[] = [
    {
      tenantId: 't1',
      runKind: 'automation_rule_run',
      runId: 'run_1',
      seq: 1,
      level: 'INFO',
      step: 'conditions',
      message: 'Matched all 2 conditions.',
      data: { conditions: [{ field: 'amount', matched: true }] },
      createdAt: new Date('2026-12-10T07:00:00.100Z'),
    },
    {
      tenantId: 't1',
      runKind: 'automation_rule_run',
      runId: 'run_1',
      seq: 2,
      level: 'WARN',
      step: 'action[1]:WEBHOOK',
      message: 'Refused: user u1 does not hold integrations:manage.',
      durationMs: 12,
      createdAt: new Date('2026-12-10T07:00:01.000Z'),
    },
    {
      tenantId: 't1',
      runKind: 'automation_rule_run',
      runId: 'run_1',
      seq: 3,
      level: 'ERROR',
      step: 'finish',
      message: 'Run finished: PARTIAL.',
      error: 'action[1] refused',
      createdAt: new Date('2026-12-10T07:00:02.000Z'),
    },
  ];

  it('renders a readable header and one line per step', () => {
    const text = renderRunLogText(header, entries);
    expect(text).toContain('Nexus run log');
    expect(text).toContain('Run:        automation_rule_run/run_1');
    expect(text).toContain('Name:       Big deal alert');
    expect(text).toContain('Status:     PARTIAL');
    expect(text).toContain('Entries:    3');
    expect(text).toContain('Matched all 2 conditions.');
    expect(text).toContain('Refused: user u1 does not hold integrations:manage.');
    expect(text).toContain('error: action[1] refused');
    expect(text).toContain('took 12ms');
    // Ordered, numbered, and each step label present.
    expect(text.indexOf('[  1]')).toBeLessThan(text.indexOf('[  2]'));
    expect(text.indexOf('[  2]')).toBeLessThan(text.indexOf('[  3]'));
    expect(text).toContain('conditions');
    expect(text).toContain('action[1]:WEBHOOK');
  });

  it('indents the structured data so it stays scannable', () => {
    const text = renderRunLogText(header, entries);
    expect(text).toContain('      {');
    expect(text).toContain('"field": "amount"');
  });

  it('says plainly when a run has no entries and where else to look', () => {
    const text = renderRunLogText(header, []);
    expect(text).toContain('No log entries were recorded for this run.');
    expect(text).toContain('/api/v1/executions/run_1');
  });
});
