import { NexusConsumer } from '@nexus/kafka';
import type { CommPrisma } from '../prisma.js';
import { tenantBound } from './tenant-bound.js';

export async function startGdprConsumer(prisma: CommPrisma): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('comm-gdpr-group');

  consumer.on('gdpr.erasure.requested', tenantBound('gdpr.erasure.requested', async (event) => {
    const payload = (event.payload ?? {}) as {
      tenantId?: string;
      subjectEmail?: string;
    };
    // The tenant is the one tenantBound bound, which is the ENVELOPE's - the
    // same field the relay writes from the outbox column and the one the policy
    // compares against. Reading payload.tenantId here instead meant a handler
    // could be bound to one tenant and query another's rows: the policy then
    // admits nothing, the deleteMany matches nothing, and the erasure reports
    // success having erased nothing.
    const tenantId = (event as { tenantId?: string }).tenantId;
    const subjectEmail = payload.subjectEmail;
    if (!tenantId || !subjectEmail) return;

    try {
      await (prisma as any).commOutbox.deleteMany({
        where: {
          tenantId,
          OR: [{ to: subjectEmail }, { body: { contains: subjectEmail, mode: 'insensitive' } }],
        },
      });
      await prisma.sequenceEnrollment.deleteMany({
        where: { tenantId, contactId: subjectEmail },
      }).catch(() => null);
    } catch (err) {
      console.error('[GDPR] Comm-service erasure failed:', err);
    }
  }));

  await consumer.subscribe(['gdpr.erasure.requested']);
  await consumer.start();
  return consumer;
}
