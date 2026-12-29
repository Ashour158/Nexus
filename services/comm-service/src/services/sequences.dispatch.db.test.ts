import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/comm-client/index.js';
import { createSequencesService } from './sequences.service.js';
import { createTemplatesService } from './templates.service.js';

const recipient = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async original => ({ ...await original<object>(), callInternalService: recipient }));
vi.mock('../lib/crm-client.js', () => ({
  fetchContactEmail: async () => ({ email: 'buyer@example.org' }),
}));

const url = process.env.NEXUS_TEST_COMM_DATABASE_URL;
it.skipIf(!url)('two dispatchers send once and suppress opted-out sequence mail once', async () => {
  const db = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(db.hostname) ||
      !/^\/(qa_[a-z0-9_]+|nexus_suite_comm_service|nexus_comm)$/.test(db.pathname)) {
    throw new Error('Expected isolated local comm QA database');
  }
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const tenantId = randomUUID(), where = { tenantId };
  const send = vi.fn().mockResolvedValue(undefined);
  const worker = createSequencesService(raw, { send }, createTemplatesService(raw));
  try {
    const template = await raw.emailTemplate.create({ data: { tenantId, name: 'Intro', htmlBody: 'Hello', variables: [] } });
    const sequence = await worker.createSequence(tenantId, { name: 'Welcome', triggerType: 'MANUAL',
      steps: [{ templateId: template.id, stepNumber: 1, delayDays: 0 }] });
    for (const doNotEmail of [false, true]) {
      recipient.mockResolvedValue({ data: { email: 'buyer@example.org', doNotEmail } });
      const enrollment = await raw.sequenceEnrollment.create({ data: {
        tenantId, sequenceId: sequence.id, contactId: randomUUID(), nextSendAt: new Date(0),
      } });
      await Promise.all([worker.processSequenceQueue(tenantId), worker.processSequenceQueue(tenantId)]);
      const row = await raw.sequenceEnrollment.findFirstOrThrow({ where: { tenantId, id: enrollment.id } });
      expect(row.status).toBe(doNotEmail ? 'UNSUBSCRIBED' : 'COMPLETED');
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(await raw.commOutbox.count({ where: { tenantId, status: 'SUPPRESSED' } })).toBe(1);
  } finally {
    await raw.commOutbox.deleteMany({ where });
    await raw.sequenceEnrollment.deleteMany({ where });
    await raw.emailSequence.deleteMany({ where });
    await raw.emailTemplate.deleteMany({ where });
    await raw.$disconnect();
  }
});
