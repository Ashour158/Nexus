import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { TOPICS } from '@nexus/kafka';
import { PrismaClient } from '../../../../node_modules/.prisma/notification-client/index.js';
import { createInAppChannel } from '../channels/in-app.channel.js';
import { startNotificationRequestConsumer } from '../consumers/notification-request.consumer.js';

const kafka = vi.hoisted(() => ({ on: vi.fn(), subscribe: vi.fn(), start: vi.fn() }));
vi.mock('@nexus/kafka', async original => ({
  ...await original<typeof import('@nexus/kafka')>(),
  NexusConsumer: vi.fn(function () { return kafka; }),
}));

const url = process.env.QA_NOTIFICATION_DATABASE_URL ?? process.env.NEXUS_TEST_NOTIFICATION_DATABASE_URL;
it.skipIf(!url)('delivers a replayed contact assignment to the new owner’s inbox once', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/^\/(qa_[a-z0-9_]+|nexus_suite_notification_service)$/.test(target.pathname)) {
    throw new Error('Expected isolated QA database');
  }
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), contact = randomUUID(), userId = 'sales-two';
  const publisher = { publish: vi.fn().mockResolvedValue(undefined) };
  const email = { send: vi.fn() };
  try {
    await startNotificationRequestConsumer({
      inApp: createInAppChannel(db, publisher as never), email: email as never,
      lookupOwner: vi.fn(), prefs: {} as never, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    expect(kafka.subscribe).toHaveBeenCalledWith([TOPICS.NOTIFICATIONS]);
    const handler = kafka.on.mock.calls.find(([event]) => event === 'notification.requested')?.[1];
    const delivery = {
      eventId: randomUUID(), tenantId, type: 'notification.requested', source: 'crm-service',
      payload: {
        channel: 'in_app', recipientId: userId, notificationType: 'contact.assigned',
        title: 'Contact assigned to you', body: 'Open the contact to review its history and next steps.',
        entityType: 'contact', entityId: contact, actionUrl: '/contacts/' + contact,
      },
    };
    await Promise.all([handler(delivery), handler(delivery)]);
    await handler(delivery);
    const rows = await db.notification.findMany({ where: { tenantId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId, channel: 'IN_APP', type: 'contact.assigned',
      actionUrl: '/contacts/' + contact, isRead: false });
    expect(publisher.publish).toHaveBeenCalledTimes(1);
    expect(email.send).not.toHaveBeenCalled();
  } finally {
    await db.notification.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
});
