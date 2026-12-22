/**
 * End-to-end: a due cadence email step reaches the mail provider.
 *
 * Three real services run in this process, none of them mocked at the seam the
 * bug lived in:
 *   - cadence-service's real queue service (`processQueue`)
 *   - crm-service's real internal reporting routes (recipient lookup + report query)
 *   - comm-service's real internal outbox route and real outbox service
 *
 * The only stand-ins are the databases (an in-memory Prisma double) and the mail
 * transport, which is the provider boundary: `EmailChannel` is the interface the
 * real SMTP channel implements, and this one records what it was asked to send.
 *
 * What this proves: the step resolves the contact's email through CRM's
 * service-token route and an email actually leaves for that address. Before the
 * fix, cadence called `GET /api/v1/contacts/:id` with the shared service token in
 * an Authorization header, was 401'd, read that as "no email on the record", and
 * recorded the step SKIPPED. Nothing was ever delivered.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerInternalReportingRoutes } from '../../crm-service/src/routes/internal-reporting.routes';
import { registerInternalOutboxRoutes } from '../../comm-service/src/routes/internal-outbox.routes';
import { createOutboxService } from '../../comm-service/src/services/outbox.service';
import { createEnrollmentsService } from '../src/services/enrollments.service';
import { registerInternalRoutes } from '../src/routes/internal.routes';
import { createQueueService } from '../src/services/queue.service';
import { memoryPrisma } from './helpers/memory-prisma';

const SERVICE_TOKEN = 'test-mesh-token';
const TENANT = 'tenant-cadence-test';

type Row = Record<string, any>;

interface SentEmail {
  to: string;
  subject: string;
  html: string;
}

interface TestRig {
  crmPrisma: Record<string, any>;
  cadencePrisma: Record<string, any>;
  outbox: ReturnType<typeof createOutboxService>;
  commPrisma: Record<string, any>;
  crmUrl: string;
  commUrl: string;
  sent: SentEmail[];
  crmRequests: Array<{ path: string; headers: Record<string, unknown> }>;
  seedStep: (options: {
    objectType?: 'CONTACT' | 'LEAD';
    objectId: string;
    stepType?: 'EMAIL' | 'SMS';
    subject?: string;
    body?: string;
  }) => { executionId: string; enrollmentId: string };
}

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

describe('cadence email step end to end', () => {
  let cadenceApp: FastifyInstance;
  let crmApp: FastifyInstance;
  let commApp: FastifyInstance;
  let rejectingApp: FastifyInstance;
  let rig: TestRig;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;

    // ── CRM: the real internal routes over an in-memory database ────────────
    const crmPrisma = memoryPrisma({
      contact: [],
      lead: [],
      deal: [],
      activity: [],
      account: [],
    });
    crmApp = Fastify({ logger: false });
    const crmRequests: TestRig['crmRequests'] = [];
    crmApp.addHook('onRequest', async (request) => {
      crmRequests.push({ path: request.url, headers: { ...request.headers } });
    });
    await registerInternalReportingRoutes(crmApp, crmPrisma as any);
    const crmUrl = await listen(crmApp);

    // ── comm-service: the real internal outbox route and outbox service ─────
    const commPrisma = memoryPrisma({ commOutbox: [] });
    const sent: SentEmail[] = [];
    const emailChannel = {
      async send(message: { to: string; subject: string; html: string }) {
        sent.push({ to: message.to, subject: message.subject, html: message.html });
        return { messageId: 'smtp-test' };
      },
    };
    const smsChannel = { async send() { return { id: 'sms-test' }; } };
    const outbox = createOutboxService(commPrisma as any, emailChannel as any, smsChannel as any);
    commApp = Fastify({ logger: false });
    await registerInternalOutboxRoutes(commApp, outbox as any);
    const commUrl = await listen(commApp);

    // ── A CRM that rejects the service token, for the failure-path test ─────
    rejectingApp = Fastify({ logger: false });
    rejectingApp.all('/api/v1/internal/*', async (_request, reply) =>
      reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } })
    );
    const rejectingUrl = await listen(rejectingApp);

    rig = {
      crmPrisma,
      outbox,
      cadencePrisma: memoryPrisma({
        stepExecution: [],
        cadenceStep: [],
        cadenceEnrollment: [],
        cadence: [],
        contact: [],
        lead: [],
      }),
      commPrisma,
      crmUrl,
      commUrl,
      sent,
      crmRequests,
      seedStep({ objectType = 'CONTACT', objectId, stepType = 'EMAIL', subject = 'Quick question', body = '<p>Hello</p>' }) {
        const enrollmentId = `enr_${rig.cadencePrisma.stepExecution.rows.length + 1}`;
        const executionId = 'c' + String(rig.cadencePrisma.stepExecution.rows.length + 1).padStart(24, '0');
        const enrolledAt = new Date(Date.now() - 120_000);
        const enrollment = {
          id: enrollmentId,
          tenantId: TENANT,
          cadenceId: 'cad_1',
          objectType,
          objectId,
          ownerId: 'user_1',
          status: 'ACTIVE',
          currentStep: 0,
          enrolledAt,
          cadence: { id: 'cad_1', tenantId: TENANT, name: 'Welcome', isActive: true },
        };
        rig.cadencePrisma.cadenceEnrollment.rows.push(enrollment);
        rig.cadencePrisma.cadenceStep.rows.push({
          id: 'step_1',
          cadenceId: 'cad_1',
          position: 0,
          type: stepType,
          subject,
          body,
          taskTitle: null,
          variantB: null,
          delayDays: 0,
          delayHours: 0,
        });
        rig.cadencePrisma.stepExecution.rows.push({
          id: executionId,
          enrollmentId,
          stepPosition: 0,
          stepType,
          status: 'PENDING',
          createdAt: enrolledAt,
          scheduledAt: new Date(Date.now() - 60_000),
          attempts: 0,
          variant: 'A',
          enrollment,
        });
        return { executionId, enrollmentId };
      },
    };

    // Seed one contact that belongs to this tenant, with an email on the record.
    (crmPrisma as any).contact.rows.push({
      id: 'con_ada',
      tenantId: TENANT,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+201000000001',
      mobile: null,
      isActive: true,
      consents: [{ channel: 'EMAIL', status: 'GRANTED', grantedAt: new Date(), source: 'TEST', expiresAt: null, withdrawnAt: null }],
      doNotEmail: false,
      doNotCall: false,
      deletedAt: null,
    });
    (crmPrisma as any).lead.rows.push({
      id: 'lea_grace',
      tenantId: TENANT,
      firstName: 'Grace',
      lastName: 'Hopper',
      email: 'grace@example.com',
      phone: '+201000000002',
      convertedAt: null,
      status: 'NEW',
      doNotContact: false,
      gdprConsent: true, gdprConsentAt: new Date(),
      deletedAt: null,
    });

    (crmPrisma as any).contact.rows.push({
      ...(crmPrisma as any).contact.rows[0], id: 'con_other_tenant', tenantId: 'other', email: 'other@example.test',
    });

    // The outbox asks cadence for a fresh eligibility decision immediately
    // before delivery, including for a completed last step.
    cadenceApp = Fastify({ logger: false });
    await registerInternalRoutes(cadenceApp, createEnrollmentsService(rig.cadencePrisma as any,
      { publish: async () => undefined } as never));
    process.env.CADENCE_SERVICE_URL = await listen(cadenceApp);
    process.env.CRM_SERVICE_URL = crmUrl;
    process.env.COMM_SERVICE_URL = commUrl;
    process.env.REJECTING_CRM_URL = rejectingUrl;
  });

  afterAll(async () => {
    await cadenceApp.close();
    await crmApp.close();
    await commApp.close();
    await rejectingApp.close();
    process.env = { ...originalEnv };
  });

  beforeEach(() => {
    rig.cadencePrisma.stepExecution.rows.length = 0;
    rig.cadencePrisma.cadenceStep.rows.length = 0;
    rig.cadencePrisma.cadenceEnrollment.rows.length = 0;
    rig.commPrisma.commOutbox.rows.length = 0;
    rig.sent.length = 0;
    rig.crmRequests.length = 0;
    process.env.CRM_SERVICE_URL = rig.crmUrl;
  });

  /**
   * The runner's sweep, faked against the rig: the real one asks nexus_sweeper which
   * executions are due and which tenant owns each; this asks the fake Prisma the same
   * question, so processQueue exercises the same scope-then-work path.
   */
  function sweepDue() {
    const rows = rig.cadencePrisma.stepExecution.rows
      .filter((row: any) => row.status === 'PENDING' && new Date(row.scheduledAt) <= new Date())
      .map((row: any) => {
        const enrollment = rig.cadencePrisma.cadenceEnrollment.rows.find(
          (e: any) => e.id === row.enrollmentId
        );
        return { executionId: row.id, tenantId: enrollment?.tenantId ?? 'tenant-a' };
      });
    return Promise.resolve(rows);
  }

  function queue() {
    const producer = { publish: async () => undefined };
    return createQueueService(rig.cadencePrisma as any, producer as any, sweepDue);
  }

  it('resolves the contact through CRM and sends the email through the mail channel', async () => {
    const { executionId } = rig.seedStep({ objectId: 'con_ada' });

    const result = await queue().processQueue();
    expect(result.processed).toBe(1);

    const execution = rig.cadencePrisma.stepExecution.rows.find((row: Row) => row.id === executionId);
    expect(execution?.status).toBe('EXECUTED');
    expect(execution?.result).toBe('queued:' + createHash('sha256').update('ada@example.com').digest('hex'));
    expect(execution?.enrollment.status).toBe('COMPLETED');

    // The email was queued for the contact's address, not skipped.
    const queued = rig.commPrisma.commOutbox.rows;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      tenantId: TENANT,
      channel: 'EMAIL',
      id: 'cadence-' + executionId,
      entityType: 'CONTACT',
      entityId: 'con_ada',
      to: 'ada@example.com',
      subject: 'Quick question',
      status: 'QUEUED',
    });

    // ...and the outbox worker hands it to the mail channel.
    const flush = await rig.outbox.processQueue(TENANT);
    expect(flush.sent).toBe(1);
    expect((await rig.outbox.processQueue(TENANT)).sent).toBe(0);
    expect(rig.sent).toHaveLength(1);
    expect(rig.sent[0]).toMatchObject({
      to: 'ada@example.com',
      subject: 'Quick question',
      html: '<p>Hello</p>',
    });
  });

  it.each(['consent withdrawn', 'cadence disabled'] as const)('suppresses before dispatch when %s after queueing', async reason => {
    rig.seedStep({ objectId: 'con_ada' });
    await queue().processQueue();
    expect(rig.commPrisma.commOutbox.rows[0]?.status).toBe('QUEUED');
    const contact = rig.crmPrisma.contact.rows.find((row: Row) => row.id === 'con_ada');
    const original = contact.consents;
    try {
      if (reason === 'consent withdrawn') {
        contact.consents = [{ channel: 'EMAIL', status: 'WITHDRAWN', withdrawnAt: new Date(), expiresAt: null }];
      } else {
        rig.cadencePrisma.cadenceEnrollment.rows[0].cadence.isActive = false;
      }
      expect((await rig.outbox.processQueue(TENANT)).sent).toBe(0);
      expect(rig.commPrisma.commOutbox.rows[0]?.status).toBe('SUPPRESSED');
      expect(rig.sent).toHaveLength(0);
    } finally {
      contact.consents = original;
    }
  });

  it('stops delivery when a lead for the same address opts out after enrollment', async () => {
    rig.seedStep({ objectId: 'con_ada' });
    await queue().processQueue();
    expect(rig.commPrisma.commOutbox.rows[0]?.status).toBe('QUEUED');
    rig.crmPrisma.lead.rows.push({ id: 'blocked', tenantId: TENANT, email: ' ADA@example.com ', doNotContact: true });
    try {
      expect((await rig.outbox.processQueue(TENANT)).sent).toBe(0);
      expect(rig.commPrisma.commOutbox.rows[0]?.status).toBe('SUPPRESSED');
      expect(rig.sent).toHaveLength(0);
    } finally {
      rig.crmPrisma.lead.rows.pop();
    }
  });

  it('does not run an inactive template or deliver through an unrelated tenant', async () => {
    const { executionId } = rig.seedStep({ objectId: 'con_ada' });
    const row = rig.cadencePrisma.stepExecution.rows[0];
    row.enrollment.cadence.isActive = false;
    await queue().processQueue();
    expect(row.status).toBe('PENDING');
    expect(rig.crmRequests).toHaveLength(0);
    expect(rig.commPrisma.commOutbox.rows).toHaveLength(0);
    row.enrollment.cadence.isActive = true;
    await queue().processQueue();
    expect(row.status).toBe('EXECUTED');
    const enrollmentService = createEnrollmentsService(rig.cadencePrisma as never, {} as never);
    expect(await enrollmentService.eligible('other-tenant', executionId)).toBe(false);
    expect(await enrollmentService.eligible(TENANT, executionId)).toBe(true);
  });

  it('calls CRM on the internal service-token path, never with a Bearer header', async () => {
    rig.seedStep({ objectId: 'con_ada' });
    await queue().processQueue();

    const recipientCall = rig.crmRequests.find((request) =>
      request.path.includes('/internal/reporting/recipient/')
    );
    expect(recipientCall).toBeDefined();
    expect(recipientCall?.headers['x-service-token']).toBe(SERVICE_TOKEN);
    expect(recipientCall?.headers['x-tenant-id']).toBe(TENANT);
    expect(recipientCall?.headers.authorization).toBeUndefined();
  });

  it('sends to a lead through the same route', async () => {
    const { executionId } = rig.seedStep({ objectType: 'LEAD', objectId: 'lea_grace' });
    await queue().processQueue();

    const execution = rig.cadencePrisma.stepExecution.rows.find((row: Row) => row.id === executionId);
    expect(execution?.status).toBe('EXECUTED');
    expect(rig.commPrisma.commOutbox.rows[0]).toMatchObject({ to: 'grace@example.com' });
  });

  it('skips a contact who opted out instead of emailing them', async () => {
    const contact = rig.crmPrisma.contact.rows.find((row: Row) => row.id === 'con_ada');
    contact.doNotEmail = true;
    try {
      const { executionId } = rig.seedStep({ objectId: 'con_ada' });
      await queue().processQueue();

      const execution = rig.cadencePrisma.stepExecution.rows.find((row: Row) => row.id === executionId);
      expect(execution?.status).toBe('SKIPPED');
      expect(String(execution?.result)).toContain('opted out');
      expect(rig.commPrisma.commOutbox.rows).toHaveLength(0);
    } finally {
      contact.doNotEmail = false;
    }
  });

  it('fails the step and schedules a retry when CRM rejects the call', async () => {
    const { executionId } = rig.seedStep({ objectId: 'con_ada' });
    process.env.CRM_SERVICE_URL = process.env.REJECTING_CRM_URL;

    await queue().processQueue();

    const execution = rig.cadencePrisma.stepExecution.rows.find((row: Row) => row.id === executionId);
    // A rejected lookup is NOT "this record has no email": the step must not
    // advance the sequence as if it had been handled.
    expect(execution?.status).toBe('PENDING');
    expect(execution?.attempts).toBe(1);
    expect(String(execution?.result)).toContain('retry');
    expect(String(execution?.result)).toContain('401');
    expect(String(execution?.result)).not.toContain('no email');
    expect(rig.commPrisma.commOutbox.rows).toHaveLength(0);
  });

  it('does not email a record that belongs to another tenant', async () => {
    const { executionId } = rig.seedStep({ objectId: 'con_other_tenant' });
    await queue().processQueue();

    const execution = rig.cadencePrisma.stepExecution.rows.find((row: Row) => row.id === executionId);
    expect(execution?.status).toBe('SKIPPED');
    expect(String(execution?.result)).toContain('not found');
    expect(rig.commPrisma.commOutbox.rows).toHaveLength(0);
  });
});
