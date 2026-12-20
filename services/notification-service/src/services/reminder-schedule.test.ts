import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/notification-client/index.js';
import type { NotificationPrisma } from '../prisma.js';
import { createInAppChannel } from '../channels/in-app.channel.js';
import { createPreferencesService } from './preferences.service.js';
import { createRemindersService } from './reminders.service.js';
import { acceptSchedule, scanTenant } from './reminder-schedule.js';

const url = process.env.NEXUS_TEST_NOTIFICATION_APP_DATABASE_URL;
it.skipIf(!url)('delivers once across concurrent scans, respects cancellations and isolates tenants', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = createTenantScopedClient(raw) as NotificationPrisma;
  const tenantId = randomUUID();
  const userId = randomUUID();
  const now = new Date(Date.now() + 2 * 60 * 60_000);
  const unavailable = async () => { throw new Error('Unrequested external delivery'); };
  const deps = { db, policies: createRemindersService(db), prefs: createPreferencesService(db),
    dispatcher: { inApp: createInAppChannel(db), email: { send: unavailable }, sms: { send: unavailable },
      whatsapp: { send: unavailable }, available: () => false } };
  try {
    await runInTenantScope({ tenantId }, async () => {
      const muted = await deps.policies.upsertPolicy(tenantId, 'MEETING_UPCOMING', {
        quietTimeZone: 'Africa/Cairo', channels: [], updatedBy: userId,
      });
      expect(muted).toMatchObject({ quietTimeZone: 'Africa/Cairo', channels: [] });
      const msg = { source: 'Activity', sourceId: 'task', userId, version: '1',
        dueAt: new Date(now.getTime() + 42 * 60_000).toISOString(), actionUrl: '/tasks',
        variables: { 'task.title': 'Review the order' }, reminderKey: 'TASK_DUE' };
      await acceptSchedule(db, tenantId, msg);
      await acceptSchedule(db, tenantId, { ...msg, version: '2', userId: null, dueAt: null });
      await acceptSchedule(db, tenantId, msg);
      await scanTenant(deps, tenantId, now);
      expect(await db.notification.count({ where: { tenantId } })).toBe(0);
      await acceptSchedule(db, tenantId, { ...msg, version: '3' });
      await scanTenant(deps, tenantId, new Date(now.getTime() - 19 * 60_000));
      expect(await db.notification.count({ where: { tenantId } })).toBe(0);
      await Promise.all([scanTenant(deps, tenantId, now), scanTenant(deps, tenantId, now)]);
      await scanTenant(deps, tenantId, now);
      const rows = await db.notification.findMany({ where: { tenantId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId, type: 'REMINDER_TASK_DUE', title: expect.stringContaining('Review the order') });
    });
    await runInTenantScope({ tenantId: randomUUID() }, async () => {
      expect(await db.notification.count({ where: { tenantId } })).toBe(0);
      expect(await db.reminderSchedule.count({ where: { tenantId } })).toBe(0);
    });
  } finally {
    await runInTenantScope({ tenantId }, async () => {
      await db.reminderPolicy.deleteMany({ where: { tenantId } });
      await db.notification.deleteMany({ where: { tenantId } });
      await db.reminderSchedule.deleteMany({ where: { tenantId } });
    });
    await raw.$disconnect();
  }
}, 30000);
