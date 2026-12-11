import { NexusConsumer } from '@nexus/kafka';
import type { FinancePrisma } from '../prisma.js';
import { withEventTenant } from './tenant-binding.js';

export async function startGdprConsumer(prisma: FinancePrisma): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('finance-gdpr-group');

  consumer.on('gdpr.erasure.requested', async (event) => {
    const payload = (event.payload ?? {}) as {
      requestId?: string;
      tenantId?: string;
      subjectEmail?: string;
    };
    const tenantId = payload.tenantId;
    const subjectEmail = payload.subjectEmail;
    if (!tenantId || !subjectEmail) return;

    try {
      await withEventTenant(tenantId, 'gdpr.erasure.requested', console, () =>
        eraseSubject(prisma, tenantId, subjectEmail)
      );
    } catch (err) {
      console.error('[GDPR] Finance-service erasure failed:', err);
    }
  });

  await consumer.subscribe(['gdpr.erasure.requested']);
  await consumer.start();
  return consumer;
}

/**
 * The erasure itself, split out so the handler above binds the tenant once around
 * the whole body rather than around each statement.
 *
 * The `tenantId` predicates stay. The binding sets the session setting the policy
 * reads; the predicate is the row filter, and removing it because "the policy
 * covers it" is how this starts matching another tenant's rows.
 */
async function eraseSubject(
  prisma: FinancePrisma,
  tenantId: string,
  subjectEmail: string
): Promise<void> {
  await prisma.invoice.updateMany({
    where: {
      tenantId,
      OR: [
        { notes: { contains: subjectEmail, mode: 'insensitive' } },
        { invoiceNumber: { contains: subjectEmail, mode: 'insensitive' } },
      ],
    },
    data: {
      notes: '[DELETED]',
    },
  });

  await prisma.quote.updateMany({
    where: {
      tenantId,
      OR: [
        { notes: { contains: subjectEmail, mode: 'insensitive' } },
        { name: { contains: subjectEmail, mode: 'insensitive' } },
      ],
    },
    data: {
      notes: '[DELETED]',
    },
  });
}
