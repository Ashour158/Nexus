import { queuedEmailResult } from './signals.js';
import { runInTenantScope } from '@nexus/service-utils';
import { InternalServiceError, callInternalService } from '@nexus/service-utils';
import { createHash } from 'node:crypto';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import type { CadencePrisma } from '../prisma.js';

/**
 * Deterministically pick the A/B bucket for an enrollment.
 *
 * The previous implementation used `enrollment.id.length % 2`, but cuid ids are
 * effectively fixed-length so that expression almost always resolved to the same
 * value — the split was heavily skewed and not random. Instead we hash the
 * enrollment id and use the low bit of the digest, which is uniformly distributed
 * (~50/50) while remaining stable for a given enrollment (so re-processing a step
 * never flips the variant).
 */
function pickVariant(enrollmentId: string): 'A' | 'B' {
  const digest = createHash('sha256').update(enrollmentId).digest();
  return (digest[0] & 1) === 1 ? 'B' : 'A';
}

/**
 * One due step, as the sweep reports it: which execution, and the tenant that owns it.
 * The sweep cannot say more than that, because it reads through the sweeper role with
 * SELECT on two tables and nothing else.
 */
export interface DueExecution {
  executionId: string;
  tenantId: string;
}

export function createQueueService(
  prisma: CadencePrisma,
  producer: NexusProducer,
  sweepDue: () => Promise<DueExecution[]>
) {
  const crmBaseUrl = () => process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
  const commBaseUrl = () => process.env.COMM_SERVICE_URL ?? 'http://localhost:3002';

  interface Recipient {
    email: string | null;
    phone: string | null;
    doNotEmail: boolean;
    doNotCall: boolean;
    doNotSms?: boolean;
  }

  /**
   * Who this enrollment's step should contact.
   *
   * Goes through CRM's internal recipient route with `x-service-token` +
   * `x-tenant-id`. The previous implementation called the end-user route
   * `GET /api/v1/contacts/:id` with the shared service token in an Authorization
   * header. That token is not a JWT, so the route 401'd every time, the 401 was
   * read as "this record has no email", and every cadence email was recorded as
   * SKIPPED. Nothing was ever delivered.
   *
   * A 404 means the record genuinely is not there (skip the step). Anything else
   * throws, so the step fails and retries instead of reporting a clean skip.
   */
  async function fetchRecipient(enrollment: {
    objectType: string;
    objectId: string;
    tenantId: string;
  }): Promise<Recipient | null> {
    if (enrollment.objectType !== 'CONTACT' && enrollment.objectType !== 'LEAD') return null;
    try {
      const body = await callInternalService<{ data?: Recipient }>({
        service: 'crm-service',
        baseUrl: crmBaseUrl(),
        path: `/api/v1/internal/reporting/recipient/${enrollment.objectType}/${enrollment.objectId}`,
        tenantId: enrollment.tenantId,
      });
      return body.data ?? null;
    } catch (err) {
      if (err instanceof InternalServiceError && err.status === 404) return null;
      throw err;
    }
  }

  type Delivery = { executionId: string; entityType: 'CONTACT' | 'LEAD'; entityId: string };

  /** Queue one email through comm-service's outbox (service-token path). */
  async function queueEmail(
    tenantId: string,
    to: string,
    subject: string,
    htmlBody: string,
    cadence: Delivery
  ): Promise<void> {
    await callInternalService({
      service: 'comm-service',
      baseUrl: commBaseUrl(),
      path: '/api/v1/internal/outbox/email-broadcast',
      method: 'POST',
      tenantId,
      body: { tenantId, recipients: [to], subject, htmlBody, cadence },
    });
  }

  /** Queue one SMS through comm-service's outbox (service-token path). */
  async function queueSms(tenantId: string, to: string, body: string, cadence: Delivery): Promise<void> {
    await callInternalService({
      service: 'comm-service',
      baseUrl: commBaseUrl(),
      path: '/api/v1/internal/outbox/sms-broadcast',
      method: 'POST',
      tenantId,
      body: { tenantId, recipients: [to], body, cadence },
    });
  }

  /** Create the CALL_TASK / LINKEDIN_TASK activity in CRM (service-token path). */
  async function createTaskActivity(
    tenantId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    await callInternalService({
      service: 'crm-service',
      baseUrl: crmBaseUrl(),
      path: '/api/v1/internal/automation/activities',
      method: 'POST',
      tenantId,
      body: { tenantId, ...payload },
    });
  }

  /**
   * Process the due steps.
   *
   * The sweep finds WHICH executions are due and which tenant owns each one, through
   * the sweeper role; every read and write that follows happens inside that tenant's
   * scope through the tenant-bound client, so the policies decide. A conversion that
   * left this loop on the scoped client without the sweep would throw on the first
   * query and the interval below would swallow it - the runner would stop executing
   * every step while the service reported healthy.
   */
  async function processQueue() {
    const due = await sweepDue();
    let processed = 0;
    for (const { executionId, tenantId } of due) {
      await runInTenantScope({ tenantId }, async () => {
      const execution = await prisma.stepExecution.findFirst({
        where: { id: executionId, status: 'PENDING', enrollment: { tenantId } },
        include: { enrollment: { include: { cadence: true } } },
      });
      if (!execution) return;
      const enrollment = execution.enrollment;
      if (enrollment.status === 'PAUSED' || !enrollment.cadence.isActive) return;
      const delivery = { executionId, entityType: enrollment.objectType, entityId: enrollment.objectId };
      if (enrollment.status !== 'ACTIVE') {
        await prisma.stepExecution.update({
          where: { id: execution.id },
          data: { status: 'SKIPPED', executedAt: new Date(), result: 'inactive enrollment' },
        });
        return;
      }
      const step = await prisma.cadenceStep.findFirst({
        where: { cadenceId: enrollment.cadenceId, position: execution.stepPosition },
      });
      if (!step) return;
      let status: 'EXECUTED' | 'FAILED' | 'SKIPPED' = 'EXECUTED';
      let result = 'ok';
      try {
        if (step.type === 'EMAIL') {
          // Only run the A/B split when a B variant is actually configured for
          // this step; otherwise always use A.
          const hasVariantB = step.variantB !== null && step.variantB !== undefined;
          const variant = hasVariantB ? pickVariant(enrollment.id) : 'A';
          const useB = variant === 'B';
          const payload = useB
            ? (step.variantB as { subject?: string; body?: string })
            : { subject: step.subject, body: step.body };

          const recipient = await fetchRecipient(enrollment);
          const email = recipient?.email ?? null;
          if (!recipient) {
            status = 'SKIPPED';
            result = `${enrollment.objectType.toLowerCase()} record not found`;
          } else if (recipient.doNotEmail) {
            status = 'SKIPPED';
            result = 'contact opted out of email';
          } else if (!email) {
            status = 'SKIPPED';
            result = 'no email on the contact/lead record';
          } else {
            // A customer-facing effect must not be reported as done when the
            // send failed: a swallowed error here used to advance the sequence
            // as if the email went out.
            await queueEmail(
              enrollment.tenantId,
              email,
              payload.subject ?? 'Cadence email',
              payload.body ?? '', delivery
            );
            result = queuedEmailResult(email);
          }

          await prisma.stepExecution.update({
            where: { id: execution.id },
            data: { variant },
          });
        } else if (step.type === 'CALL_TASK' || step.type === 'LINKEDIN_TASK') {
          // Create the task via the CRM internal automation route (service-token
          // guarded, tenant taken from the header and body) — the supported
          // service-to-service write path; the plain /api/v1/activities route is
          // end-user-JWT gated and would 401 for a service caller.
          await createTaskActivity(enrollment.tenantId, {
            type: 'TASK',
            subject: step.taskTitle ?? `${step.type} task`,
            ownerId: enrollment.ownerId,
            contactId: enrollment.objectType === 'CONTACT' ? enrollment.objectId : undefined,
            leadId: enrollment.objectType === 'LEAD' ? enrollment.objectId : undefined,
            priority: 'NORMAL',
            customFields: { source: 'cadence', stepType: step.type, cadenceId: enrollment.cadenceId, enrollmentId: enrollment.id },
          });
        } else if (step.type === 'SMS') {
          const recipient = await fetchRecipient(enrollment);
          const phone = recipient?.phone ?? null;
          if (!recipient) {
            status = 'SKIPPED';
            result = `${enrollment.objectType.toLowerCase()} record not found`;
          } else if (recipient.doNotCall || recipient.doNotSms) {
            status = 'SKIPPED';
            result = 'contact opted out of SMS';
          } else if (!phone) {
            status = 'SKIPPED';
            result = 'no phone on the contact/lead record';
          } else {
            // Queue through comm-service's SMS outbox, exactly like the EMAIL
            // step. Delivery is env-gated on Twilio in comm-service; a queue
            // failure throws so the step does not advance as if it were sent.
            await queueSms(enrollment.tenantId, phone, step.body ?? '', delivery);
          }
        }
      } catch (err) {
        status = 'FAILED';
        result = err instanceof Error ? err.message : String(err);
      }

      // A failed effect retries with backoff instead of advancing the
      // sequence; after MAX_ATTEMPTS it stays FAILED (operator-visible via the
      // execution status and the cadence.step.failed event) and the enrollment
      // does not move on — the sequence must never claim delivery it didn't make.
      const MAX_ATTEMPTS = 3;
      if (status === 'FAILED') {
        const attempts = (execution.attempts ?? 0) + 1;
        if (attempts < MAX_ATTEMPTS) {
          const backoffMs = 10 * 60 * 1000 * 4 ** (attempts - 1); // 10m, 40m
          await prisma.stepExecution.update({
            where: { id: execution.id },
            data: {
              status: 'PENDING',
              attempts,
              scheduledAt: new Date(Date.now() + backoffMs),
              result: `retry ${attempts}/${MAX_ATTEMPTS} scheduled: ${result}`,
            },
          });
        } else {
          await prisma.stepExecution.update({
            where: { id: execution.id },
            data: { status: 'FAILED', attempts, executedAt: new Date(), result },
          });
          await producer.publish(TOPICS.WORKFLOWS, {
            type: 'cadence.step.failed',
            tenantId: enrollment.tenantId,
            payload: {
              enrollmentId: enrollment.id,
              cadenceId: enrollment.cadenceId,
              stepPosition: execution.stepPosition,
              stepType: execution.stepType,
              error: result,
            },
          });
        }
        return;
      }

      const advanced = await prisma.$transaction(async tx => {
        const next = await tx.cadenceStep.findFirst({
          where: { cadenceId: enrollment.cadenceId, position: { gt: execution.stepPosition } },
          orderBy: { position: 'asc' },
        });
        const active = await tx.cadenceEnrollment.updateMany({
          where: { id: enrollment.id, tenantId, status: 'ACTIVE', currentStep: execution.stepPosition, enrolledAt: enrollment.enrolledAt },
          data: next ? { currentStep: next.position } : { status: 'COMPLETED' },
        });
        if (!active.count) return false;
        await tx.stepExecution.update({
          where: { id: execution.id, status: 'PENDING' },
          data: { status, executedAt: new Date(), result },
        });
        if (next) await tx.stepExecution.create({
          data: {
            enrollmentId: enrollment.id, stepPosition: next.position, stepType: next.type,
            scheduledAt: new Date(Date.now() + next.delayDays * 86400000 + next.delayHours * 3600000),
            status: 'PENDING',
          },
        });
        return true;
      });
      if (!advanced) return;
      await producer.publish(TOPICS.WORKFLOWS, {
        type: 'cadence.step.processed',
        tenantId: enrollment.tenantId,
        payload: { enrollmentId: enrollment.id, stepPosition: execution.stepPosition, status },
      });
      });
      processed += 1;
    }
    return { processed };
  }

  function startQueueWorker() {
    const timer = setInterval(() => {
      void processQueue().catch((err) => {
        // The sweep is the one step that is not tenant-scoped; a failure there is a
        // sweeper problem (grants, URL) and must be visible rather than swallowed.
        console.error('[cadence] step runner sweep failed:', err instanceof Error ? err.message : err);
      });
    }, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }

  return { processQueue, startQueueWorker };
}
