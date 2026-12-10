/**
 * Readable execution logs.
 *
 * Every run in this service — a workflow execution, an automation-rule firing, a
 * scheduled action, an escalation tier, an approval decision — writes its steps
 * here as it goes. The goal is the one thing an operator needs at 2am when a rule
 * "did something weird": a single ordered timeline in plain language, saying
 * what the engine checked, what it did, what it refused and why.
 *
 * Two rules the writer must never break:
 *   1. Logging never fails a run. Every write is best-effort and swallowed.
 *   2. Logging never leaks a secret. Values are redacted by key name and
 *      truncated before they are stored, so a token pasted into a webhook
 *      header, an Authorization header or a customer's card number does not end
 *      up in a log an admin can read.
 */

export type RunKind =
  | 'workflow_execution'
  | 'automation_rule_run'
  | 'scheduled_action'
  | 'escalation'
  | 'approval_request';

export const RUN_KINDS: RunKind[] = [
  'workflow_execution',
  'automation_rule_run',
  'scheduled_action',
  'escalation',
  'approval_request',
];

export type RunLogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface RunLogEntryInput {
  tenantId: string;
  runKind: RunKind;
  runId: string;
  level?: RunLogLevel;
  /** Machine-stable label for the step, e.g. `action[0]:SEND_NOTIFICATION`. */
  step: string;
  message: string;
  data?: unknown;
  durationMs?: number;
  error?: string;
}

export interface RunLogEntryRow {
  id?: string;
  tenantId: string;
  runKind: string;
  runId: string;
  seq: number;
  level: string;
  step: string;
  message: string;
  data?: unknown;
  durationMs?: number | null;
  error?: string | null;
  createdAt: Date | string;
}

/** Minimal Prisma surface the writer needs (kept narrow so tests can fake it). */
export interface RunLogStore {
  runLogEntry: {
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
    findMany?: (args: unknown) => Promise<RunLogEntryRow[]>;
  };
}

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[-_]?key|apikey|cookie|credential|signature|private[-_]?key|cvv|cvc|card[-_]?number)/i;
const MAX_STRING = 500;
const MAX_ARRAY = 25;
const MAX_DEPTH = 6;

/** Redact by key name, truncate long strings, and clip deep/wide structures. */
export function redactValue(value: unknown, keyHint?: string, depth = 0): unknown {
  if (keyHint && SECRET_KEY.test(keyHint)) return '***redacted***';
  if (value === null || value === undefined) return value ?? null;

  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}… (${value.length} chars)` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const clipped = value.slice(0, MAX_ARRAY).map((v) => redactValue(v, undefined, depth + 1));
    if (value.length > MAX_ARRAY) clipped.push(`… ${value.length - MAX_ARRAY} more`);
    return clipped;
  }
  if (typeof value === 'object') {
    if (depth >= MAX_DEPTH) return '[nested object omitted]';
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [k, v] of entries.slice(0, 50)) {
      out[k] = redactValue(v, k, depth + 1);
    }
    if (entries.length > 50) out.__truncated = `${entries.length - 50} more keys`;
    return out;
  }
  return String(value);
}

/** Redact an arbitrary payload for storage in a log entry. */
export function redact(value: unknown): unknown {
  return redactValue(value);
}

/**
 * Create a run-log writer bound to one store.
 *
 * `seq` is kept per (runKind, runId) in memory for the life of the writer, which
 * is enough to keep one run's entries ordered: a run is executed start to finish
 * by one writer instance. Rows also carry `createdAt`, so a reader that sees a
 * gap in `seq` (a restart mid-run) still sorts correctly by time.
 */
export function createRunLog(store: RunLogStore, opts?: { logger?: { warn: (obj: unknown, msg?: string) => void } }) {
  const seqByRun = new Map<string, number>();

  function nextSeq(runKind: string, runId: string): number {
    const key = `${runKind}:${runId}`;
    const next = (seqByRun.get(key) ?? 0) + 1;
    seqByRun.set(key, next);
    return next;
  }

  return {
    /** Append one entry. Never throws. */
    async write(entry: RunLogEntryInput): Promise<void> {
      try {
        await store.runLogEntry.create({
          data: {
            tenantId: entry.tenantId,
            runKind: entry.runKind,
            runId: entry.runId,
            seq: nextSeq(entry.runKind, entry.runId),
            level: entry.level ?? 'INFO',
            step: entry.step.slice(0, 200),
            message: entry.message.slice(0, 2000),
            data: entry.data === undefined ? undefined : (redact(entry.data) as object),
            durationMs: entry.durationMs ?? undefined,
            error: entry.error ? entry.error.slice(0, 2000) : undefined,
          },
        });
      } catch (err) {
        opts?.logger?.warn({ err, runId: entry.runId, step: entry.step }, 'Run log write failed');
      }
    },

    /** Append several entries in order. Never throws. */
    async writeMany(entries: RunLogEntryInput[]): Promise<void> {
      for (const entry of entries) await this.write(entry);
    },

    /**
     * Read a run's entries oldest-first. Returns [] rather than throwing when the
     * run is unknown — the route decides whether that is a 404 (it checks the run
     * itself first).
     */
    async read(runKind: RunKind, runId: string, limit = 500): Promise<RunLogEntryRow[]> {
      if (!store.runLogEntry.findMany) return [];
      const rows = await store.runLogEntry.findMany({
        where: { runKind, runId },
        orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }],
        take: Math.min(2000, Math.max(1, limit)),
      });
      return rows;
    },
  };
}

export type RunLog = ReturnType<typeof createRunLog>;

// ─── Rendering ───────────────────────────────────────────────────────────────

export interface RunLogHeader {
  runKind: string;
  runId: string;
  tenantId: string;
  title?: string;
  status?: string;
  trigger?: string;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  extra?: Record<string, string | number | null | undefined>;
}

function iso(value: Date | string | null | undefined): string {
  if (!value) return '-';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function clockOf(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '--:--:--.---';
  return d.toISOString().slice(11, 23);
}

function indentJson(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
}

/**
 * Render a run as plain text a human can read top to bottom.
 *
 * Deliberately plain: no markdown tables, no colour, fixed-width so it reads the
 * same in a terminal, a log viewer, a ticket or an email.
 */
export function renderRunLogText(header: RunLogHeader, entries: RunLogEntryRow[]): string {
  const lines: string[] = [];
  const rule = '='.repeat(72);

  lines.push('Nexus run log');
  lines.push(rule);
  lines.push(`Run:        ${header.runKind}/${header.runId}`);
  if (header.title) lines.push(`Name:       ${header.title}`);
  lines.push(`Tenant:     ${header.tenantId}`);
  if (header.trigger) lines.push(`Trigger:    ${header.trigger}`);
  if (header.status) lines.push(`Status:     ${header.status}`);
  lines.push(`Started:    ${iso(header.startedAt)}`);
  lines.push(`Finished:   ${iso(header.finishedAt)}`);
  for (const [key, value] of Object.entries(header.extra ?? {})) {
    if (value === null || value === undefined || value === '') continue;
    lines.push(`${`${key}:`.padEnd(12)}${value}`);
  }
  lines.push(`Entries:    ${entries.length}`);
  lines.push(rule);

  if (entries.length === 0) {
    lines.push('');
    lines.push('No log entries were recorded for this run.');
    lines.push('If the run predates run logging, the workflow step rows still hold the node history:');
    lines.push(`  GET /api/v1/executions/${header.runId}`);
    return lines.join('\n');
  }

  const stepWidth = Math.min(
    28,
    Math.max(10, ...entries.map((e) => (e.step ?? '').length))
  );

  for (const entry of entries) {
    const level = (entry.level ?? 'INFO').padEnd(5);
    const duration = typeof entry.durationMs === 'number' ? `${entry.durationMs}ms` : '';
    lines.push('');
    lines.push(
      `[${String(entry.seq).padStart(3, ' ')}] ${clockOf(entry.createdAt)} ${level} ${(entry.step ?? '').padEnd(stepWidth)} ${entry.message}`
    );
    if (duration) lines.push(`      took ${duration}`);
    if (entry.error) lines.push(`      error: ${entry.error}`);
    if (entry.data !== undefined && entry.data !== null) lines.push(indentJson(entry.data));
  }

  return lines.join('\n');
}

/**
 * Build the header for a run from whatever the owning table knows. Kept here so
 * the route and the tests render identical text.
 */
export function buildHeader(input: {
  runKind: string;
  runId: string;
  tenantId: string;
  title?: string | null;
  status?: string | null;
  trigger?: string | null;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  extra?: Record<string, string | number | null | undefined>;
}): RunLogHeader {
  return {
    runKind: input.runKind,
    runId: input.runId,
    tenantId: input.tenantId,
    title: input.title ?? undefined,
    status: input.status ?? undefined,
    trigger: input.trigger ?? undefined,
    startedAt: input.startedAt ?? undefined,
    finishedAt: input.finishedAt ?? undefined,
    extra: input.extra,
  };
}
