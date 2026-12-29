import { registerReferenceRepair } from '@nexus/service-utils';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import rateLimit from '@fastify/rate-limit';
import {
  checkDatabase,
  createService,
  globalErrorHandler,
  optionalEnv,
  registerHealthRoutes,
  requestTenantScopeHook,
  requireEnv,
  startService,
} from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { PrismaClient } from '../../../node_modules/.prisma/workflow-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createScopedWorkflowPrisma, createWorkflowPrisma } from './prisma.js';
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
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';

startTracing({ serviceName: 'workflow-service' });
const prismaHealth = new (PrismaClient as any)({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10 }),
    },
  },
});
const prisma = createWorkflowPrisma();
// Request path, Kafka handlers and every timer query through the tenant-scoped client. The plain
// client is left for the SLA scanner and for the one cross-tenant read a sweep is allowed:
// nexus_active_tenants(), reached through rawClientOf(). A timer has no request context, so each
// one enumerates its tenants and runs each tenant's work inside runInTenantScope.
const scopedPrisma = createScopedWorkflowPrisma(prisma);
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


/**
 * Seed the request's tenant so the tenant-scoped client can bind it. One shared hook, so the
 * binding is the same in every service and proved once by a route-level test in service-utils:
 * the JWT's tenant for a user request, requestContext for an internal x-service-token route.
 * Without it the client refuses the query, and under the launch posture the policies would hide
 * every row: a list answers 200 with an empty array and a read by id answers 404 for a row that exists.
 */
app.addHook('preHandler', requestTenantScopeHook());

registerReferenceRepair(app, 'workflow-service', scopedPrisma);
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
  gdprConsumer = await startGdprConsumer(prisma);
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

const executions = createExecutionsService(scopedPrisma, producer);

// Resume any PAUSED executions whose resumeAt has passed (poll every 30 s).
// No request context here, so the tick walks tenants: nexus_active_tenants() names them
// (ids only), and each tenant's paused executions are resumed inside that tenant's scope.
setInterval(async () => {
  try {
    const now = new Date();
    const tenants = await activeTenants(rawClientOf(scopedPrisma), 'WorkflowExecution');
    for (const tenantId of tenants) {
      await runInTenantScope({ tenantId }, async () => {
        const due = await scopedPrisma.workflowExecution.findMany({
          where: { tenantId, status: 'PAUSED', resumeAt: { lte: now } },
          select: { id: true },
          take: 50,
        });
        const CONCURRENCY = 5;
        for (let i = 0; i < due.length; i += CONCURRENCY) {
          const batch = due.slice(i, i + CONCURRENCY);
          await Promise.all(
            batch.map(({ id }: { id: string }) =>
              executions.resumeDueExecution(id).catch((err) => app.log.warn({ err, id }, 'execution resume failed'))
            )
          );
        }
      });
    }
  } catch (err) {
    app.log.warn({ err }, 'Paused execution poll failed');
  }
}, 30_000);

// Fire recurring-schedule automation rules (triggerType === 'schedule'). Claims
// each due occurrence atomically, so a restart or a second replica cannot
// double-run it. Tick interval: WORKFLOW_RULE_SCHEDULE_TICK_MS (default 30 s).
startRuleScheduler(scopedPrisma, producer, app.log);

// Scan active SLA definitions for breaches (poll every 60 s)
startSlaScanner(prisma, app.log, 60_000, producer);

// Fire schedule-triggered workflows (trigger === 'schedule') on a timer.
// Tick interval configurable via WORKFLOW_SCHEDULE_TICK_MS (default 60 s).
startScheduleTrigger(scopedPrisma, producer, app.log);

// CommandCenter — advance due journey enrollments (resumeAt <= now) on a timer.
// Tick interval configurable via JOURNEY_SCHEDULE_TICK_MS (default 30 s).
startJourneyScheduler(scopedPrisma, producer, app.log);

// WF-DEPTH — execute due time-delayed / date-relative automation actions
// (ScheduledAutomationAction rows). Re-checks each rule's criteria at fire time
// and runs the action(s) through the shared engine node handlers. Uses the same
// producer so NOTIFY/EMAIL actions can publish. Tick interval configurable via
// SCHEDULED_ACTION_TICK_MS (default 30 s).
startScheduledActionPoller(scopedPrisma, producer, app.log);

// WF-DEPTH — Escalation Rules: walk ACTIVE EscalationInstances up their tier
// ladder, firing each tier's action at its due time. Tick interval configurable
// via ESCALATION_TICK_MS (default 60 s).
startEscalationPoller(scopedPrisma, producer, app.log);

await registerGraphQL(app, scopedPrisma);

await startService(app, port, async (a) => {
  await registerRoutes(a, scopedPrisma, producer);
});