import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/notification-client/index.js';
import type { NotificationPrisma } from '../prisma.js';
import { createInAppChannel } from '../channels/in-app.channel.js';
import { createPreferencesService } from './preferences.service.js';
import { createRemindersService } from './reminders.service.js';
import { acceptSchedule, scanTenant } from './reminder-schedule.js';
import { startReminderStateConsumer } from '../consumers/notification-request.consumer.js';

const broker = vi.hoisted(() => new Map<string, (envelope: unknown) => Promise<void>>());
vi.mock('@nexus/kafka', async original => ({ ...await original<object>(), NexusConsumer: class {
  on(key: string, handler: (e: unknown) => Promise<void>) { broker.set(key, handler); }
  async subscribe() {}
  async start() {}
} }));

const owner = process.env.NEXUS_TEST_NOTIFICATION_DATABASE_URL;
const app = process.env.NEXUS_TEST_NOTIFICATION_APP_DATABASE_URL;
for (const url of [owner, app]) {
  if (url && !/^postgresql:\/\/(?:[^@/]+@)?(?:127\.0\.0\.1|localhost):\d+\/(?:nexus_suite_notification_service|qa_[a-z0-9_]+)(?:\?|$)/.test(url)) {
    throw new Error('Use a local test database');
  }
}
type Envelope = { tenantId: string; topic: string; eventType: string;
  payload: { reminderKey: string; userId: string | null; version: string } };

// Run the production SQL triggers in an isolated, rolled-back schema. Keep
// the source column projections minimal so the suite requires only its own
// database. No writes to CRM, Finance, Ticket or Approval databases.
async function emit(raw: PrismaClient, tenant: string, delivery: Date) {
  const schema = 'probe_' + randomUUID().replaceAll('-', '');
  const envelopes: Envelope[] = [];
  const rollback = new Error('fixture rollback');
  try {
    await raw.$transaction(async tx => {
      const sql = (statement: string) => tx.$executeRawUnsafe(statement);
      await sql('CREATE SCHEMA ' + schema);
      await sql('SET LOCAL search_path TO ' + schema);
      await sql('CREATE SEQUENCE reminder_revision');
      await sql('CREATE TABLE "OutboxMessage" (id text, topic text, "tenantId" text, "aggregateId" text, "eventType" text, headers jsonb, payload jsonb, status text, "createdAt" timestamp, "updatedAt" timestamp)');
      const tables = {
        Activity: 'subject text, type text, "dueDate" timestamp, "startDate" timestamp',
        Deal: 'name text, "expectedCloseDate" timestamp',
        Lead: '"firstName" text, "lastName" text, "assignedTo" text, "createdAt" timestamp',
        Quote: '"quoteNumber" text, total numeric, currency text, "validUntil" timestamp, "expiresAt" timestamp, "archivedAt" timestamp',
        SalesOrder: 'name text',
        Invoice: '"orderId" text, "invoiceNumber" text, total numeric, currency text, "dueDate" timestamp',
        Contract: 'name text, "endDate" timestamp',
        Ticket: 'subject text, "assigneeId" text, "firstResponseDueAt" timestamp, "resolutionDueAt" timestamp, "firstRespondedAt" timestamp, "slaPausedAt" timestamp',
        ApprovalRequest: '"currentStep" int, module text, "updatedAt" timestamp',
        ApprovalStep: '"requestId" text, "approverId" text, "createdAt" timestamp, "order" int',
      };
      for (const [name, fields] of Object.entries(tables)) {
        await sql('CREATE TABLE "' + name + '" (id text, "tenantId" text DEFAULT \'' + tenant +
          '\', "ownerId" text DEFAULT \'first\', status text, "deletedAt" timestamp, ' + fields + ')');
      }
      for (const [service, migration] of [
        ...['crm','finance','ticket','approval'].map(name => [name,'20261220140000_reminder_delivery']),
        ['ticket','20261221002000_pending_customer_clock'], ['finance','20261222170000_invoice_reminder_owner'],
      ]) {
        const source = readFileSync(new URL('../../../' + service + '-service/prisma/migrations/' + migration + '/migration.sql', import.meta.url), 'utf8');
        for (const [statement] of source.matchAll(/CREATE (?:OR REPLACE )?FUNCTION reminder_[\s\S]*?\$\$;|CREATE TRIGGER reminder_[\s\S]*?;/g)) {
          await sql(statement);
        }
      }
      for (const [name, type, status, due, after] of [
        ['Activity','TASK','PLANNED','dueDate',false], ['Activity','MEETING','PLANNED','startDate',false],
        ['Activity','FOLLOW_UP','IN_PROGRESS','dueDate',true], ['Deal','deal','OPEN','expectedCloseDate',false],
        ['Lead','lead','NEW','createdAt',true], ['Quote','quote','SENT','validUntil',false],
        ['Invoice','due','SENT','dueDate',false], ['Invoice','past','OVERDUE','dueDate',true],
        ['Contract','contract','ACTIVE','endDate',false], ['Ticket','ticket','OPEN','resolutionDueAt',false],
        ['ApprovalStep','approval','PENDING','createdAt',true],
      ] as const) {
        const stamp = (n: number) => new Date(delivery.getTime() + (after ? -90+n : 6+n) * 60000).toISOString();
        if (name === 'Invoice') await sql(`INSERT INTO "SalesOrder"(id) VALUES ('${type}')`);
        if (name === 'ApprovalStep') await sql(`INSERT INTO "ApprovalRequest"(id,status,"currentStep",module) VALUES ('request','PENDING',1,'Quote')`);
        const extra = name === 'Activity' ? [',type',",'" + type + "'"]
          : name === 'Invoice' ? [',"orderId"',",'" + type + "'"]
          : name === 'ApprovalStep' ? [',"requestId","order","approverId"',",'request',1,'first'"]
          : name === 'Ticket' ? [',"assigneeId"',",'first'"] : ['', ''];
        await sql(`INSERT INTO "${name}" (id,status,"${due}"${extra[0]}) VALUES ('${type}','${status}','${stamp(0)}'${extra[1]})`);
        for (const i of [1,2]) {
          const field = name === 'Ticket' ? 'assigneeId' : name === 'ApprovalStep' ? 'approverId' : 'ownerId';
          await sql(`UPDATE "${name === 'Invoice' ? 'SalesOrder' : name}" SET "${field}"='owner${i}' WHERE id='${type}'`);
          await sql(`UPDATE "${name}" SET "${due}"='${stamp(i)}' WHERE id='${type}'`);
        }
      }
      const collect = () => tx.$queryRawUnsafe<Envelope[]>('SELECT topic,"eventType","tenantId",payload FROM "OutboxMessage" ORDER BY (payload->>\'version\')::bigint');
      envelopes.push(...await collect());
      await sql('TRUNCATE "OutboxMessage"');
      for (const name of Object.keys(tables).filter(t => !['SalesOrder','ApprovalRequest'].includes(t))) {
        const status = new Map([['Ticket','RESOLVED'],['ApprovalStep','APPROVED'],['Quote','ACCEPTED'],
          ['Invoice','PAID'],['Contract','EXPIRED'],['Lead','CONVERTED'],['Deal','WON']]).get(name) ?? 'COMPLETED';
        await sql(`UPDATE "${name}" SET status='${status}'`);
      }
      envelopes.push(...await collect());
      throw rollback;
    }, { timeout: 25000 });
  } catch (err) { if (err !== rollback) throw err; }
  return envelopes;
}

it.skipIf(!app || !owner)('cancels and replays every SQL source through the tenant-bound state consumer', async () => {
  const source = new PrismaClient({ datasources: { db: { url: owner } } });
  const raw = new PrismaClient({ datasources: { db: { url: app } } });
  const db = createTenantScopedClient(raw) as NotificationPrisma;
  const tenantId = randomUUID();
  const now = new Date(Date.now() + 2 * 86400000);
  const blocked = async () => { throw new Error('Vendor disabled'); };
  const deps = { db, policies: createRemindersService(db), prefs: createPreferencesService(db),
    dispatcher: { inApp: createInAppChannel(db), email: { send: blocked }, sms: { send: blocked },
      whatsapp: { send: blocked }, available: () => false } };
  try {
    const events = await emit(source, tenantId, now);
    const live = events.filter(e => e.payload.userId);
    const cancellations = events.filter(e => !e.payload.userId);
    expect(new Set(live.map(e => e.payload.reminderKey)).size).toBe(11);
    expect(new Set(cancellations.map(e => e.payload.reminderKey)).size).toBe(11);
    expect(events.every(e => e.topic === 'nexus.platform.notifications' && e.tenantId === tenantId)).toBe(true);
    await startReminderStateConsumer((tenant, payload) => acceptSchedule(db, tenant, payload));
    const deliver = (e: Envelope) => broker.get(e.eventType)!(e);
    await Promise.all([...live].reverse().map(deliver));
    await runInTenantScope({ tenantId }, async () => {
      const rows = await db.reminderSchedule.findMany({ where: { tenantId } });
      expect(rows.every(r => r.userId === 'owner2')).toBe(true);
      expect(rows.length).toBeGreaterThanOrEqual(11);
      for (const key of new Set(live.map(e => e.payload.reminderKey))) {
        await deps.policies.upsertPolicy(tenantId, key, { enabled: true, leadTimeMinutes: 30, channels: ['IN_APP'] });
      }
      await scanTenant(deps, tenantId, now);
      await scanTenant(deps, tenantId, now);
      expect(await db.notification.count({ where: { tenantId, userId: 'owner2' } })).toBe(11);
      await db.notification.deleteMany({ where: { tenantId } });
      await db.reminderSchedule.deleteMany({ where: { tenantId } });
      await Promise.all(live.map(deliver));
      const cancelDuringLookup = async (tenant: string, user: string) => {
        await Promise.all(cancellations.map(deliver));
        return deps.prefs.getEffectivePreferences(tenant, user);
      };
      await scanTenant({ ...deps, prefs: { ...deps.prefs, getEffectivePreferences: cancelDuringLookup } }, tenantId, now);
      await Promise.all(live.map(deliver));
      await scanTenant(deps, tenantId, new Date(now.getTime() + 3600000));
      expect(await db.notification.count({ where: { tenantId } })).toBe(0);
      expect(await db.reminderSchedule.count({ where: { tenantId, nextCheck: { not: null } } })).toBe(0);
    });
  } finally {
    await runInTenantScope({ tenantId }, async () => {
      await db.notification.deleteMany({ where: { tenantId } });
      await db.reminderSchedule.deleteMany({ where: { tenantId } });
      await db.reminderPolicy.deleteMany({ where: { tenantId } });
    });
    await raw.$disconnect();
    await source.$disconnect();
  }
}, 45000);
