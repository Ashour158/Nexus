import { superviseConsumers } from './consumers/startup.js';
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
const consumers = superviseConsumers(producer, {
  triggers: () => startTriggerConsumer(scopedPrisma, producer, app.log),
  automation: () => startAutomationConsumer(scopedPrisma, producer),
  ...(process.env.AUTOMATION_DLQ_PERSIST_ENABLED === 'false' ? {} : {
    deadLetters: () => startAutomationDlqReplayConsumer(scopedPrisma, producer),
  }),
  branches: () => startBranchConsumer(scopedPrisma, producer),
  approvals: () => startApprovalConsumer(scopedPrisma, producer, app.log),
  erasure: () => startGdprConsumer(prisma),
  scoring: () => startRecordScoringConsumer(scopedPrisma, producer, app.log),
  journeys: () => startJourneyEnrollmentConsumer(scopedPrisma, producer, app.log),
}, app.log);
// Keep liveness separate from readiness so a broker outage does not
// restart every worker while it is recovering its subscriptions.
app.addHook('onRequest', async (request, reply) => {
  if (request.routeOptions.url !== '/ready') return;
  const missing = consumers.missing();
  if (missing.length) return reply.code(503).send({
    service: 'workflow-service', status: 'degraded',
    checks: missing.map(name => ({ name: 'consumer-' + name, status: 'fail' })),
  });
});
registerHealthRoutes(app, 'workflow-service', [() => checkDatabase(prismaHealth)]);
app.setErrorHandler(globalErrorHandler);
await consumers.start();
app.addHook('onClose', async () => consumers.stop());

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