import { z } from 'zod';
import { rawClientOf, runInTenantScope } from '@nexus/service-utils';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';
import type { NotificationPrisma } from '../prisma.js';
import type { PreferencesService } from './preferences.service.js';
import type { ReminderChannelsDispatcher, RemindersService } from './reminders.service.js';

const sourceKeys: Record<string, string[]> = {
  Activity: ['TASK_DUE', 'MEETING_UPCOMING', 'FOLLOWUP_OVERDUE'],
  Deal: ['DEAL_CLOSING_SOON', 'DEAL_STAGNANT'],
  Lead: ['LEAD_UNASSIGNED'],
  Quote: ['QUOTE_EXPIRING'],
  Invoice: ['INVOICE_DUE', 'INVOICE_OVERDUE'],
  Contract: ['SUBSCRIPTION_RENEWAL'],
  Ticket: ['SLA_BREACH_WARNING'],
  ApprovalStep: ['APPROVAL_PENDING'],
};
const message = z.object({
  source: z.string(), sourceId: z.string().min(1), reminderKey: z.string(),
  userId: z.string().nullable(), dueAt: z.string().datetime({ offset: true }).nullable(),
  variables: z.record(z.string(), z.unknown()).nullable(), actionUrl: z.string().regex(/^\/[a-z-]+$/).nullable(),
  version: z.string().regex(/^[1-9]\d{0,18}$/),
}).refine(v => Object.hasOwn(sourceKeys, v.source) && sourceKeys[v.source]?.includes(v.reminderKey));

// Each source database increments its own sequence under the record lock.
// Keep a tombstone when a user cancels, even if cancellation arrives first.
export async function acceptSchedule(db: NotificationPrisma, tenantId: string, input: unknown) {
  const m = message.parse(input);
  const due = m.userId && m.dueAt ? new Date(m.dueAt) : null;
  const vars = JSON.stringify(m.variables ?? {});
  await db.$executeRaw`
    INSERT INTO "ReminderSchedule" ("tenantId",source,"sourceId","reminderKey",version,
        "userId","dueAt",variables,"actionUrl","nextCheck")
    VALUES (${tenantId},${m.source},${m.sourceId},${m.reminderKey},${BigInt(m.version)},
        ${m.userId},${due}::timestamptz AT TIME ZONE 'UTC',${vars}::jsonb,${m.actionUrl},
        ${due ? new Date() : null}::timestamptz AT TIME ZONE 'UTC')
    ON CONFLICT ("tenantId",source,"sourceId","reminderKey") DO UPDATE
    SET version=EXCLUDED.version, "userId"=EXCLUDED."userId", "dueAt"=EXCLUDED."dueAt",
        variables=EXCLUDED.variables, "actionUrl"=EXCLUDED."actionUrl", "nextCheck"=EXCLUDED."nextCheck",
        "lastSentAt"=CASE WHEN ("ReminderSchedule"."userId","ReminderSchedule"."dueAt")
          IS DISTINCT FROM (EXCLUDED."userId",EXCLUDED."dueAt") THEN NULL ELSE "ReminderSchedule"."lastSentAt" END
    WHERE "ReminderSchedule".version < EXCLUDED.version
  `;
}

type Deps = {
  db: NotificationPrisma;
  policies: RemindersService;
  prefs: PreferencesService;
  dispatcher: ReminderChannelsDispatcher;
};
const after = new Set(['FOLLOWUP_OVERDUE','INVOICE_OVERDUE','APPROVAL_PENDING','LEAD_UNASSIGNED','DEAL_STAGNANT']);
const minute = 60_000;
const callbackWindow = 15 * minute;

// This is delivery evidence, not a second alert channel. A declined or unavailable
// channel never bypasses user preferences. A cancellation clears dueAt immediately.
export async function callbackDelivery(db: NotificationPrisma, tenantId: string, userId: string, now: Date) {
  const rows = await db.reminderSchedule.findMany({
    where: { tenantId, userId, source: 'Activity', reminderKey: 'TASK_DUE',
      dueAt: { gte: new Date(now.getTime() - 7 * 86400000), lte: now },
      variables: { path: ['callback'], equals: true } },
    select: { sourceId: true, dueAt: true, lastSentAt: true, variables: true },
    orderBy: [{ lastSentAt: { sort: 'desc', nulls: 'first' } }, { dueAt: 'desc' }, { sourceId: 'asc' }],
    take: 21,
  });
  return {
    more: rows.length > 20,
    items: rows.slice(0, 20).map(row => {
      const title = (row.variables as Record<string, unknown>)['task.title'];
      return { id: row.sourceId, title: typeof title === 'string' ? title : 'Callback',
        dueAt: row.dueAt, sentAt: row.lastSentAt,
        status: row.lastSentAt ? 'sent' : now.getTime() >= row.dueAt!.getTime() + callbackWindow ? 'missed' : 'pending' };
    }),
  };
}

export async function scanTenant(deps: Deps, tenantId: string, now: Date) {
  const { db, policies, prefs, dispatcher } = deps;
  const due = await db.reminderSchedule.findMany({
    where: { tenantId, nextCheck: { lte: now } }, orderBy: { nextCheck: 'asc' }, take: 200,
  });
  if (!due.length) return;
  const config = new Map((await policies.listPolicies(tenantId)).map(p => [p.key, p]));
  for (const row of due) {
    const { userId, source, sourceId, reminderKey, version, dueAt, lastSentAt } = row;
    const where = { tenantId, source, sourceId, reminderKey, version, nextCheck: row.nextCheck };
    const policy = config.get(reminderKey);
    const update = (nextCheck: Date | null, sent?: Date) => db.reminderSchedule.updateMany({
      where, data: { nextCheck, ...(sent && { lastSentAt: sent }) },
    });
    // A callback is an appointment at the chosen instant. Allow the scanner
    // one polling/retry window, without sending a stale callback hours later.
    const callback = source === 'Activity' && reminderKey === 'TASK_DUE' &&
      (row.variables as Record<string, unknown> | null)?.callback === true;
    if (!policy || !userId || !dueAt || (callback ? now.getTime() >= dueAt.getTime() + callbackWindow
      : !after.has(reminderKey) && dueAt <= now)) {
      await update(null);
      continue;
    }
    const first = dueAt.getTime() + (callback ? 0 : after.has(reminderKey) ? 1 : -1) * policy.leadTimeMinutes * minute;
    const repeat = callback ? 0 : (policy.repeatMinutes ?? 0) * minute;
    if (lastSentAt && !repeat) { await update(null); continue; }
    const planned = lastSentAt ? lastSentAt.getTime() + repeat : first;
    // Check callbacks every two minutes so a recovered channel or re-enabled
    // policy can deliver before the 15-minute grace period expires.
    const retryDelay = (callback ? 2 : 15) * minute;
    if (planned > now.getTime() || !policy.enabled) {
      // Re-evaluate changed policies even for deadlines several months away.
      await update(new Date(now.getTime() + (planned > now.getTime() ? Math.min(15 * minute, planned - now.getTime()) : retryDelay)));
      continue;
    }
    const claim = new Date(now.getTime() + 5 * minute);
    if ((await update(claim)).count !== 1) continue;
    const variables = Object.fromEntries(Object.entries(row.variables as Record<string, unknown>).map(([k,v]) => [k,String(v ?? '')]));
    const userGlobalPrefs = await prefs.getEffectivePreferences(tenantId, userId);
    // A reassignment, reschedule or cancellation can revoke our lease while loading preferences.
    if (!await db.reminderSchedule.findFirst({ where: { ...where, nextCheck: claim }, select: { version: true } })) continue;
    const result = await policies.dispatchReminder({
      tenantId, userId, reminderKey, entityType: source, entityId: sourceId, actionUrl: source === 'Ticket' ? `/tickets/${encodeURIComponent(sourceId)}` : row.actionUrl ?? undefined,
      variables: { ...variables, ...(source==='Lead' && String(variables['lead.name']).includes('"ciphertext"') ? {'lead.name':'Unassigned lead'} : {}), leadTime: String(Math.max(0, Math.ceil((dueAt.getTime() - now.getTime()) / minute))) },
      userGlobalPrefs, dispatcher, now,
      dedupKey: JSON.stringify([source, sourceId, reminderKey, userId, dueAt.getTime(), lastSentAt?.getTime() ?? 0]),
    });
    const sent = result.delivered.length > 0;
    await db.reminderSchedule.updateMany({
      where: { ...where, nextCheck: claim },
      data: {
        nextCheck: sent ? (repeat ? new Date(now.getTime() + repeat) : null) : new Date(now.getTime() + retryDelay),
        ...(sent && { lastSentAt: now }),
      },
    });
  }
}

export function startReminderWorker(deps: Deps, raw: NotificationPrisma, log: { warn(obj: unknown, message: string): void }) {
  let active: Promise<void> | undefined;
  const run = async () => {
    for (const tenantId of await activeTenants(rawClientOf(raw), 'ReminderSchedule')) {
      await runInTenantScope({ tenantId }, () => scanTenant(deps, tenantId, new Date()))
        .catch(err => log.warn({ err, tenantId }, 'Reminder scan failed for workspace'));
    }
  };
  const tick = () => {
    if (!active) active = run().catch(err => log.warn({ err }, 'Reminder scan failed')).finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, minute);
  timer.unref();
  tick();
  return async () => { clearInterval(timer); await active; };
}
