/**
 * Proof: the SLA breach sweep breaches, on a real database, and a sweeper role
 * that has lost its grant fails loudly instead of sweeping quietly.
 *
 * Why this exists. Everything about the cross-tenant sweeper was reviewed and
 * nothing about it was run: no Postgres in the author's sandbox, and a gate that
 * reads text cannot tell a working grant from a declared one. This script is the
 * run. It is a file rather than a shell history so it can be re-run by whoever
 * reviews the change, and so it can become the CI job later.
 *
 * What it needs:
 *   ADMIN_DATABASE_URL      a role that can seed rows and change grants (postgres)
 *   BLUEPRINT_DATABASE_URL  the application database, schema already migrated
 *   SWEEPER_DATABASE_URL    the same database as the nexus_sweeper role
 * and the sweeper migration applied to that database:
 *   psql "$BLUEPRINT_DATABASE_URL" -f infrastructure/postgres/migrations/20261212000000_sweeper_role.sql
 *
 * What it does NOT prove: the service as a process. `index.ts` awaits a Kafka
 * producer at boot and there is no broker here, so nothing in this script starts
 * the HTTP server or runs a container health probe. The sweep is exercised by
 * calling its own `runOnce`, which is the same function the interval calls.
 */
import { Client } from 'pg';
import { PrismaClient } from '../../../node_modules/.prisma/blueprint-client/index.js';
import { startSlaPoller } from '../src/workers/sla-poller.js';

const ADMIN = process.env.ADMIN_DATABASE_URL;
const SWEEPER = process.env.SWEEPER_DATABASE_URL;
if (!ADMIN) throw new Error('ADMIN_DATABASE_URL is required');
if (!SWEEPER) throw new Error('SWEEPER_DATABASE_URL is required');

const TENANT = 'proof-tenant-0001';
const MODULE = 'DEAL';

interface Result {
  name: string;
  ok: boolean;
  expected: string;
  actual: string;
}

const results: Result[] = [];
function record(name: string, ok: boolean, expected: string, actual: string): void {
  results.push({ name, ok, expected, actual });
  // A pass prints what it saw, not only that it passed: a green with no values is
  // a green nobody can audit.
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (ok) {
    console.log(`       ${actual}`);
  } else {
    console.log(`       expected: ${expected}`);
    console.log(`       actual:   ${actual}`);
  }
}

/** A producer stand-in. The sweep's job here is the database write and the event
 *  it emits; a real broker would add a network dependency to a proof about grants. */
function recordingProducer(): { publish: (topic: string, message: unknown) => Promise<void>; events: Array<{ topic: string; message: unknown }> } {
  const events: Array<{ topic: string; message: unknown }> = [];
  return {
    events,
    publish: async (topic: string, message: unknown) => {
      events.push({ topic, message });
    },
  };
}

function recordingLogger(): {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  lines: Array<{ level: string; args: unknown[] }>;
} {
  const lines: Array<{ level: string; args: unknown[] }> = [];
  const push = (level: string) => (...args: unknown[]) => {
    lines.push({ level, args });
  };
  return { lines, info: push('info'), warn: push('warn'), error: push('error') };
}

const prismaFactory = (url: string) => new PrismaClient({ datasources: { db: { url } } });

// Prisma maps DateTime to `timestamp(3)` WITHOUT a time zone and reads it back as
// UTC, while `now()` returns the server's local wall clock. A fixture written as
// `now() - interval` is therefore stored in local time and compared as if it were
// UTC, which is two hours off here and makes a due row look like a future one.
// The fixture writes UTC so it agrees with how the application writes the column.
async function seedDueRecord(admin: Client, recordId: string, minutesAgo: number): Promise<void> {
  await admin.query(
    `INSERT INTO public."BlueprintRecordState"
       (id, "tenantId", module, "recordId", "playbookId", "currentStageId", history, "slaDueAt", "slaBreached", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, (now() AT TIME ZONE 'UTC') - ($7 || ' minutes')::interval, false, now(), now())
     ON CONFLICT (id) DO UPDATE SET "slaBreached" = false, "slaBreachedAt" = NULL, "slaDueAt" = (now() AT TIME ZONE 'UTC') - ($7 || ' minutes')::interval`,
    [recordId, TENANT, MODULE, recordId, 'proof-playbook', 'proof-stage', String(minutesAgo)]
  );
}

async function breachedAt(admin: Client, recordId: string): Promise<Date | null> {
  const { rows } = await admin.query(
    `SELECT "slaBreached" AS breached, "slaBreachedAt" AS at FROM public."BlueprintRecordState" WHERE id = $1`,
    [recordId]
  );
  return rows[0]?.breached ? (rows[0].at as Date) : null;
}

async function main(): Promise<void> {
  const admin = new Client({ connectionString: ADMIN });
  await admin.connect();

  // ── Case 1: a due record is breached, and the event is published ──────────
  {
    const recordId = 'proof-due-1';
    await seedDueRecord(admin, recordId, 120);
    const producer = recordingProducer();
    const log = recordingLogger();
    const poller = await startSlaPoller(prismaFactory, producer as never, log as never);
    poller.stop();
    const result = await poller.runOnce();
    const at = await breachedAt(admin, recordId);
    const event = producer.events.find(
      (e) => (e.message as { type?: string })?.type === 'blueprint.sla.breached'
    );
    record(
      'a record past its SLA is breached and emits blueprint.sla.breached',
      result.breached === 1 && result.failed === 0 && at !== null && event !== undefined,
      'breached = 1, failed = 0, row marked breached with a timestamp, one blueprint.sla.breached event',
      `breached = ${result.breached}, failed = ${result.failed}, row breached = ${at !== null}, event = ${event !== undefined}`
    );
  }

  // ── Case 2: a record that is not yet due is left alone ────────────────────
  {
    const recordId = 'proof-not-due-1';
    await seedDueRecord(admin, recordId, -120); // two hours in the FUTURE
    const producer = recordingProducer();
    const log = recordingLogger();
    const poller = await startSlaPoller(prismaFactory, producer as never, log as never);
    poller.stop();
    const result = await poller.runOnce();
    const at = await breachedAt(admin, recordId);
    record(
      'a record whose SLA has not elapsed is not breached',
      at === null && result.failed === 0,
      'row left unbreached, and the sweep reports nothing failed',
      `row breached = ${at !== null}, breached = ${result.breached}, failed = ${result.failed}`
    );
  }

  // ── Case 3: a grant missing at startup is loud ────────────────────────────
  {
    await admin.query(`REVOKE SELECT ON public."BlueprintRecordState" FROM nexus_sweeper`);
    let threw: unknown = null;
    try {
      const poller = await startSlaPoller(prismaFactory, recordingProducer() as never, recordingLogger() as never);
      poller.stop();
    } catch (err) {
      threw = err;
    }
    const message = threw instanceof Error ? threw.message : String(threw);
    record(
      'a missing SELECT grant stops the poller at startup, by name',
      threw !== null && /BlueprintRecordState/.test(message),
      'startSlaPoller throws and the message names BlueprintRecordState',
      threw === null ? 'no error thrown: the poller started without its grant' : message.split('\n')[0]
    );
    await admin.query(`GRANT SELECT ON public."BlueprintRecordState" TO nexus_sweeper`);
  }

  // ── Case 4: a grant lost AFTER startup, which is the quiet one ────────────
  //
  // This is the case the whole exercise is for. The startup check passes, the
  // interval is running, and then the grant goes away. Every per-row failure in
  // the poller is caught and logged, so the question is what the caller sees.
  {
    const recordId = 'proof-lost-grant-1';
    const producer = recordingProducer();
    const log = recordingLogger();
    const poller = await startSlaPoller(prismaFactory, producer as never, log as never);
    poller.stop();

    await seedDueRecord(admin, recordId, 90);
    await admin.query(
      `REVOKE UPDATE ("slaBreached", "slaBreachedAt", "updatedAt") ON public."BlueprintRecordState" FROM nexus_sweeper`
    );

    let threw: unknown = null;
    let result: { scanned: number; breached: number; failed: number } | null = null;
    try {
      result = await poller.runOnce();
    } catch (err) {
      threw = err;
    }

    const errors = log.lines.filter((l) => l.level === 'error');
    const at = await breachedAt(admin, recordId);
    const event = producer.events.find(
      (e) => (e.message as { type?: string })?.type === 'blueprint.sla.breached'
    );

    // The finding this case was written for: a sweep that could not write must
    // report that it could not write. `failed` is the value that carries it; a
    // bare breach count made this case indistinguishable from a quiet night.
    const visible = result !== null && result.failed > 0;
    record(
      'a grant lost after startup is visible to the caller, not only to the log',
      visible,
      'runOnce() reports failed > 0, so the caller can tell it apart from a night with no breaches',
      `threw = ${threw === null ? 'no' : 'yes'}, runOnce() = ${result === null ? 'threw' : JSON.stringify(result)}, ` +
        `row breached = ${at !== null}, error log lines = ${errors.length}, event published = ${event !== undefined}`
    );

    await admin.query(
      `GRANT UPDATE ("slaBreached", "slaBreachedAt", "updatedAt") ON public."BlueprintRecordState" TO nexus_sweeper`
    );
  }

  await admin.end();

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} cases pass` +
      (failed.length ? `; ${failed.map((f) => f.name).join('; ')}` : '')
  );
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error('proof harness error:', err);
  // Exit explicitly: a construction failure leaves the pg client connected, and a
  // harness that hangs instead of failing reads as a timeout rather than an answer.
  process.exit(1);
});
