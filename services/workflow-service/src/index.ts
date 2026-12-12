import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import rateLimit from '@fastify/rate-limit';
import {
  checkDatabase,
  createService,
  globalErrorHandler,
  optionalEnv,
  registerHealthRoutes,
  requireEnv,
  startService,
} from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { PrismaClient } from '../../../node_modules/.prisma/workflow-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createWorkflowPrisma } from './prisma.js';
import { createWorkflowSweeper } from './lib/tenant-sweep.js';
import { createTenantScopedClient, enterTenantScope, runInTenantScope } from '@nexus/service-utils';
import { registerRoutes } from './routes/index.js';
import { startTriggerConsumer } from './consumers/trigger.consumer.js';
import { startAutomationConsumer } from './consumers/automation.consumer.js';
import { startAutomationDlqReplayConsumer } from './consumers/automation-dlq.consumer.js';
import { startBranchConsumer } from './consumers/branch.consumer.js';
import { startApprovalConsumer } from './consumers/approval.consumer.js';
import { startGdprConsumer } from './consumers/gdpr.consumer.js';
import { startSlaScanner } from './services/sla-scanner.js';
import { startScheduleTrigger } from './services/schedule-trigger.js';
import { startJourneyEnrollmentConsumer } from './consumers/journey-enrollment.consumer.js';
import { startJourneyScheduler } from './services/journey-engine.js';
import { startScheduledActionPoller } from './services/scheduled-actions.service.js';
import { startRuleScheduler } from './services/rule-scheduler.js';
import { startEscalationPoller } from './services/escalation.js';
import { startRecordScoringConsumer } from './consumers/record-scoring.consumer.js';
import { createExecutionsService } from './services/executions.service.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'workflow-service' });
const prismaHealth = new (PrismaClient as any)({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10 }),
    },
  },
});
const prisma = createWorkflowPrisma();
/**
 * The client every request, consumer and engine path uses.
 *
 * This service had no tenant mechanism at all: a bare client, the tenant passed
 * as an argument, and roughly six hundred `tenantId` references that nothing
 * enforced at the database. Wrapping the client here is what makes the policies
 * bite on the paths that already filter, and refuse the ones that do not.
 *
 * The pollers below still take the unwrapped `prisma`: their scans are
 * cross-tenant by nature and converting them to the role-bound sweeper path is the
 * next stage of this branch, not something to fake by leaving them on a client
 * that would silently read nothing.
 */
const scopedPrisma = createTenantScopedClient(prisma as any);

const producer = new NexusProducer('workflow-service');

const env = requireEnv(['DATABASE_URL', 'JWT_SECRET']);
const port = Number(optionalEnv('PORT', '3007'));
const jwtSecret = env.JWT_SECRET;

const app = await createService({
  name: 'workflow-service',
  port,
  jwtSecret,
  corsOrigins: optionalEnv('CORS_ORIGINS', 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim()),
});

// Parameterless transition POSTs (e.g. /journeys/:id/activate | /pause | /archive)
// take no body, but a client that sends `Content-Type: application/json` with an
// EMPTY body makes Fastify's default JSON parser throw FST_ERR_CTP_EMPTY_JSON_BODY
// → an unhandled 500. Treat an empty/whitespace JSON body as `{}` so these routes
// (which read nothing off request.body) succeed regardless of the empty payload.
app.addContentTypeParser(
  'application/json',
  { parseAs: 'string' },
  (_req, body: string, done) => {
    const raw = typeof body === 'string' ? body.trim() : body;
    if (!raw) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw as string));
    } catch (err) {
      (err as { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  }
);
await app.register(rateLimit, {
  global: true,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req, context) => ({
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});

// The six scheduled sweeps ask cross-tenant questions ("which rules are due",
// "which executions are paused and due") that no tenant can answer. They read their
// candidates as nexus_sweeper, which holds SELECT and nothing else, and do every
// claim inside the row's own tenant on the scoped client. If the sweeper cannot be
// built the timers still start but the candidate reads fail loudly rather than
// silently returning nothing, which is what they did before.
const sweep = await createWorkflowSweeper(app.log as any).catch((err) => {
  app.log.error({ err }, 'workflow-service: cross-tenant sweeper unavailable (SWEEPER_DATABASE_URL or its grants); scheduled sweeps will NOT run');
  return null;
});

// Bind the request's tenant for the RLS session, after the JWT hook has run.
// `requestContext.tenantId` is set from the verified JWT on an ordinary route and
// from `x-tenant-id` under the service token on an internal one;
// `request.user.tenantId` is the fallback. A request with neither binds nothing and
// the client refuses rather than running unscoped.
app.addHook('preHandler', async (request) => {
  const ctx = (request as any).requestContext;
  const fromContext = ctx?.get?.('tenantId');
  const user = (request as any).user;
  const tenantId = typeof fromContext === 'string' && fromContext ? fromContext : user?.tenantId;
  if (typeof tenantId === 'string' && tenantId) {
    enterTenantScope({ tenantId, userId: user?.sub ?? ctx?.get?.('userId') });
  }
});

registerHealthRoutes(app, 'workflow-service', [() => checkDatabase(prismaHealth)]);
app.setErrorHandler(globalErrorHandler);

let branchConsumer: Awaited<ReturnType<typeof startBranchConsumer>> | null = null;
let approvalConsumer: Awaited<ReturnType<typeof startApprovalConsumer>> | null = null;
let gdprConsumer: Awaited<ReturnType<typeof startGdprConsumer>> | null = null;
let journeyEnrollmentConsumer: Awaited<ReturnType<typeof startJourneyEnrollmentConsumer>> | null = null;
let automationConsumer: Awaited<ReturnType<typeof startAutomationConsumer>> | null = null;
let automationDlqReplayConsumer: Awaited<ReturnType<typeof startAutomationDlqReplayConsumer>> | null = null;
let recordScoringConsumer: Awaited<ReturnType<typeof startRecordScoringConsumer>> | null = null;
try {
  await producer.connect();
  await startTriggerConsumer(scopedPrisma, producer, app.log);
  // Cross-module automation-rules consumer — fail-open, isolated from the others.
  try {
    automationConsumer = await startAutomationConsumer(scopedPrisma, producer);
  } catch (err) {
    app.log.warn({ err }, 'Automation-rules consumer failed to start');
  }
  // WF-OPS DLQ intake — persists every parked automation event to DeadLetterEvent
  // for the /api/v1/dlq admin replay surface. On by default; the legacy auto
  // re-drive is a separate opt-in (AUTOMATION_DLQ_REPLAY_ENABLED) handled inside
  // the consumer. Set AUTOMATION_DLQ_PERSIST_ENABLED=false to disable intake.
  if (process.env.AUTOMATION_DLQ_PERSIST_ENABLED !== 'false') {
    try {
      automationDlqReplayConsumer = await startAutomationDlqReplayConsumer(scopedPrisma, producer);
      app.log.info('Automation DLQ intake/replay consumer started');
    } catch (err) {
      app.log.warn({ err }, 'Automation DLQ intake/replay consumer failed to start');
    }
  }
  branchConsumer = await startBranchConsumer(scopedPrisma, producer);
  approvalConsumer = await startApprovalConsumer(scopedPrisma, producer, app.log);
  gdprConsumer = await startGdprConsumer(scopedPrisma);
  // WF-DEPTH scoring + threshold-alert consumer — fail-open, never blocks the rest.
  try {
    recordScoringConsumer = await startRecordScoringConsumer(scopedPrisma, producer, app.log);
  } catch (err) {
    app.log.warn({ err }, 'Record-scoring consumer failed to start');
  }
  // CommandCenter auto-enrollment — fail-open, never blocks the other consumers.
  try {
    journeyEnrollmentConsumer = await startJourneyEnrollmentConsumer(scopedPrisma, producer, app.log);
  } catch (err) {
    app.log.warn({ err }, 'Journey enrollment consumer failed to start');
  }
  app.log.info('Workflow trigger + branch + approval + journey consumers started');
} catch (err) {
  app.log.warn({ err }, 'Workflow Kafka consumers failed to start');
}

app.addHook('onClose', async () => {
  try { await branchConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'Branch consumer disconnect failed'); }
  try { await approvalConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'Approval consumer disconnect failed'); }
  try { await gdprConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'GDPR consumer disconnect failed'); }
  try { await journeyEnrollmentConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'Journey enrollment consumer disconnect failed'); }
  try { await automationConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'Automation-rules consumer disconnect failed'); }
  try { await automationDlqReplayConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'Automation DLQ replay consumer disconnect failed'); }
  try { await recordScoringConsumer?.disconnect(); } catch (err) { app.log.warn({ err }, 'Record-scoring consumer disconnect failed'); }
  try { await producer.disconnect(); } catch (err) { app.log.warn({ err }, 'Producer disconnect failed'); }
});

const executions = createExecutionsService(scopedPrisma as any, producer);

// Resume any PAUSED executions whose resumeAt has passed (poll every 30 s)
setInterval(async () => {
  if (!sweep) return;
  try {
    // Which paused executions are due is a cross-tenant question. Read as the
    // application role with no tenant bound this returned 0 rows without raising, so
    // nothing was ever resumed and the poller reported success every 30 seconds. The
    // candidate read is the sweeper's; each resume runs inside its own tenant.
    const due = await sweep.workflowExecution.findMany({
      where: { status: 'PAUSED', resumeAt: { lte: new Date() } },
      select: { id: true, tenantId: true },
      take: 50,
    });
    const CONCURRENCY = 5;
    for (let i = 0; i < due.length; i += CONCURRENCY) {
      const batch = due.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(({ id, tenantId }: { id: string; tenantId: string }) =>
          runInTenantScope({ tenantId }, () =>
            executions.runExecution(id).catch((err) => app.log.warn({ err, id }, 'execution resume failed'))
          )
        )
      );
    }
  } catch (err) {
    app.log.warn({ err }, 'Paused execution poll failed');
  }
}, 30_000);

// Fire recurring-schedule automation rules (triggerType === 'schedule'). Claims
// each due occurrence atomically, so a restart or a second replica cannot
// double-run it. Tick interval: WORKFLOW_RULE_SCHEDULE_TICK_MS (default 30 s).
startRuleScheduler(prisma, sweep as any, producer, app.log);

// Scan active SLA definitions for breaches (poll every 60 s)
startSlaScanner(prisma, sweep as any, app.log, 60_000, producer);

// Fire schedule-triggered workflows (trigger === 'schedule') on a timer.
// Tick interval configurable via WORKFLOW_SCHEDULE_TICK_MS (default 60 s).
startScheduleTrigger(prisma, sweep as any, producer, app.log);

// CommandCenter — advance due journey enrollments (resumeAt <= now) on a timer.
// Tick interval configurable via JOURNEY_SCHEDULE_TICK_MS (default 30 s).
startJourneyScheduler(prisma, sweep as any, producer, app.log);

// WF-DEPTH — execute due time-delayed / date-relative automation actions
// (ScheduledAutomationAction rows). Re-checks each rule's criteria at fire time
// and runs the action(s) through the shared engine node handlers. Uses the same
// producer so NOTIFY/EMAIL actions can publish. Tick interval configurable via
// SCHEDULED_ACTION_TICK_MS (default 30 s).
startScheduledActionPoller(prisma, sweep as any, producer, app.log);

// WF-DEPTH — Escalation Rules: walk ACTIVE EscalationInstances up their tier
// ladder, firing each tier's action at its due time. Tick interval configurable
// via ESCALATION_TICK_MS (default 60 s).
startEscalationPoller(prisma, sweep as any, producer, app.log);

await registerGraphQL(app, scopedPrisma as any);

await startService(app, port, async (a) => {
  await registerRoutes(a, scopedPrisma as any, producer);
});