import { NexusConsumer } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import { tenantBound } from '../lib/tenant-bound.js';

/**
 * GDPR erasure consumer for workflow-service.
 * Anonymizes workflow executions and steps that reference the erased contact.
 */
export async function startGdprConsumer(prisma: WorkflowPrisma): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('workflow-service.gdpr');

  consumer.on('gdpr.erasure.requested', tenantBound('gdpr.erasure.requested', async (event) => {
    const payload = event.payload as Record<string, unknown>;
    const tenantId = event.tenantId;
    const email = String(payload.email ?? '');
    if (!email) return;

    // Anonymize workflow executions that may contain PII in trigger payloads
    const executions = await prisma.workflowExecution.findMany({
      where: { tenantId },
    });

    for (const exec of executions) {
      const triggerPayload = exec.triggerPayload as Record<string, unknown> | null;
      if (triggerPayload && JSON.stringify(triggerPayload).includes(email)) {
        const anonymized = JSON.parse(
          JSON.stringify(triggerPayload).replace(new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '[REDACTED]')
        );
        await prisma.workflowExecution.update({
          where: { id: exec.id },
          data: { triggerPayload: anonymized },
        });
      }
    }

    // Acknowledge completion implicitly by not throwing
  }));

  // auth-service publishes erasure to a topic literally named
  // 'gdpr.erasure.requested' (routes/gdpr.routes.ts), NOT to the audit topic —
  // this consumer subscribed AUDIT and so never received a single erasure, while
  // the crm/comm/finance GDPR consumers (which subscribe the literal topic) all
  // worked. Personal data in workflow state therefore survived an erasure request.
  await consumer.subscribe(['gdpr.erasure.requested']);
  await consumer.start();
  return consumer;
}
