import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/notification-client/index.js';
import type { NotificationPrisma } from '../prisma.js';
import { createInAppChannel } from '../channels/in-app.channel.js';
import { createPreferencesService } from './preferences.service.js';
import { createRemindersService } from './reminders.service.js';
import { acceptSchedule, scanTenant, callbackDelivery } from './reminder-schedule.js';

const url = process.env.NEXUS_TEST_NOTIFICATION_APP_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_notification_service|nexus_notification)$/.test(target.pathname)) {
    throw new Error('Expected a local notification test database');
  }
}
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
      const callback = { ...msg, sourceId: 'callback', variables: { ...msg.variables, callback: true } };
      await acceptSchedule(db, tenantId, callback);
      const revised = { ...callback, version: '2', dueAt: new Date(now.getTime() + 50 * 60_000).toISOString() };
      await acceptSchedule(db, tenantId, revised);
      await acceptSchedule(db, tenantId, callback);
      await scanTenant(deps, tenantId, new Date(callback.dueAt));
      expect(await db.notification.count({ where: { tenantId } })).toBe(1);
      const at = new Date(revised.dueAt);
      await Promise.all([scanTenant(deps, tenantId, at), scanTenant(deps, tenantId, at)]);
      // The first send committed, but the relay missed its broker ACK. Both
      // consumer groups may receive the original revision again after delivery.
      const where = { tenantId, source: 'Activity', sourceId: callback.sourceId, reminderKey: 'TASK_DUE' };
      const sent = await db.reminderSchedule.findFirstOrThrow({ where });
      expect(sent.lastSentAt).toEqual(at);
      await Promise.all([acceptSchedule(db, tenantId, revised), acceptSchedule(db, tenantId, revised)]);
      expect(await db.reminderSchedule.findMany({ where })).toEqual([sent]);
      await scanTenant(deps, tenantId, at);
      expect(await db.notification.count({ where: { tenantId } })).toBe(2);

      // An unavailable channel can recover before the 15-minute callback deadline.
      const pending = { ...revised, sourceId: 'retry' };
      await acceptSchedule(db, tenantId, pending);
      await acceptSchedule(db, tenantId, { ...pending, sourceId: 'expired',
        dueAt: new Date(at.getTime() - 14 * 60_000).toISOString() });
      const outage = { ...deps, policies: { ...deps.policies, dispatchReminder: async () => ({ delivered: [] }) } };
      await scanTenant(outage, tenantId, at);
      expect(await db.notification.count({ where: { tenantId } })).toBe(2);
      expect((await callbackDelivery(db, tenantId, userId, at)).items).toContainEqual(
        expect.objectContaining({ id: 'retry', status: 'pending' }));
      const recovered = new Date(at.getTime() + 2 * 60_000);
      await Promise.all([scanTenant(deps, tenantId, recovered), scanTenant(deps, tenantId, recovered)]);
      await scanTenant(deps, tenantId, new Date(at.getTime() + 15 * 60_000));
      expect(await db.notification.count({ where: { tenantId, entityId: 'retry' } })).toBe(1);
      expect(await db.notification.count({ where: { tenantId, entityId: 'expired' } })).toBe(0);
      const evidence = await callbackDelivery(db, tenantId, userId, recovered);
      expect(evidence.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'retry', status: 'sent', sentAt: recovered }),
        expect.objectContaining({ id: 'expired', status: 'missed', sentAt: null }),
      ]));
      expect((await callbackDelivery(db, tenantId, randomUUID(), recovered)).items).toHaveLength(0);
      await acceptSchedule(db, tenantId, { ...pending, sourceId: 'expired', version: '3', dueAt: null });
      expect((await callbackDelivery(db, tenantId, userId, recovered)).items.some(item => item.id === 'expired')).toBe(false);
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

it.skipIf(!url)('rejects stale schedules after two owner changes and a quiet-hours cancellation for every catalog key', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = createTenantScopedClient(raw) as NotificationPrisma;
  const tenantId = randomUUID();
  const now = new Date(Date.now() + 48 * 3600_000);
  now.setUTCHours(2, 0, 0, 0);
  const unavailable = async () => { throw new Error('External delivery blocked'); };
  const deps = { db, policies: createRemindersService(db), prefs: createPreferencesService(db),
    dispatcher: { inApp: createInAppChannel(db), email: { send: unavailable }, sms: { send: unavailable },
      whatsapp: { send: unavailable }, available: () => false } };
  const contracts = {
    Activity: ['TASK_DUE', 'MEETING_UPCOMING', 'FOLLOWUP_OVERDUE'], Deal: ['DEAL_CLOSING_SOON', 'DEAL_STAGNANT'],
    Lead: ['LEAD_UNASSIGNED'], Quote: ['QUOTE_EXPIRING'], Invoice: ['INVOICE_DUE', 'INVOICE_OVERDUE'],
    Contract: ['SUBSCRIPTION_RENEWAL'], Ticket: ['SLA_BREACH_WARNING'], ApprovalStep: ['APPROVAL_PENDING'],
  };
  const keys = Object.values(contracts).flat();
  const after = ['FOLLOWUP_OVERDUE','INVOICE_OVERDUE','APPROVAL_PENDING','LEAD_UNASSIGNED','DEAL_STAGNANT'];
  try {
    await runInTenantScope({ tenantId }, async () => {
      expect((await deps.policies.listPolicies(tenantId)).map(p => p.key).sort()).toEqual(keys.sort());
      for (const [source, names] of Object.entries(contracts)) for (const reminderKey of names) {
        await deps.policies.upsertPolicy(tenantId, reminderKey, { channels: ['IN_APP'], enabled: true, updatedBy: 'admin',
          leadTimeMinutes: 30, quietHoursStart: '01:00', quietHoursEnd: '05:00', quietTimeZone: 'UTC' });
        for (const sourceId of ['live', 'cancelled']) {
          const event = (version: number) => ({
            source, sourceId, reminderKey, userId: 'owner' + version, version: String(version), variables: {}, actionUrl: null,
            dueAt: new Date(now.getTime() + (after.includes(reminderKey) ? -90 + version : 15 + version) * 60_000).toISOString(),
          });
          for (const version of [1,2,3]) await acceptSchedule(db, tenantId, event(version));
          if (sourceId === 'cancelled') await acceptSchedule(db, tenantId, { ...event(4), userId: null, dueAt: null });
          await acceptSchedule(db, tenantId, event(2));
        }
      }
      await scanTenant(deps, tenantId, now);
      await scanTenant(deps, tenantId, new Date(now.getTime() + 5 * 3600_000));
      const rows = await db.notification.findMany({ where: { tenantId } });
      expect(rows.map(row => row.type).sort()).toEqual(keys.map(key => 'REMINDER_' + key).sort());
      expect(rows.every(row => row.userId === 'owner3' && row.entityId === 'live')).toBe(true);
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
