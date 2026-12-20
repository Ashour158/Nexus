import type { NotificationPrisma } from '../prisma.js';
import type { NotificationChannel } from '../../../../node_modules/.prisma/notification-client/index.js';
import type { EffectivePreferences } from './preferences.service.js';

export type ReminderGroup = 'SALES' | 'FINANCE' | 'TASKS' | 'SUPPORT' | 'GOVERNANCE';

export interface ReminderCatalogEntry {
  key: string;
  label: string;
  description: string;
  group: ReminderGroup;
  defaultEnabled: boolean;
  defaultChannels: NotificationChannel[];
  defaultLeadTimeMinutes: number;
  defaultSubject: string;
  defaultMessage: string;
}

/**
 * Authoritative catalog of every system-wide reminder (messaging & email).
 * Every item can be independently turned ON or OFF per tenant and per user.
 */
export const REMINDER_CATALOG: readonly ReminderCatalogEntry[] = [
  {
    key: 'TASK_DUE',
    label: 'Task Due Reminder',
    description: 'Remind task owners before a task deadline arrives.',
    group: 'TASKS',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL'],
    defaultLeadTimeMinutes: 60,
    defaultSubject: 'Reminder: Task "{{task.title}}" is due soon',
    defaultMessage: 'Your task "{{task.title}}" is due at {{task.dueAt}}.',
  },
  {
    key: 'MEETING_UPCOMING',
    label: 'Upcoming Meeting Reminder',
    description: 'Notify reps and attendees before scheduled meetings or demos.',
    group: 'TASKS',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'WHATSAPP'],
    defaultLeadTimeMinutes: 30,
    defaultSubject: 'Upcoming meeting: {{meeting.title}}',
    defaultMessage: 'Reminder: "{{meeting.title}}" starts in {{leadTime}} minutes.',
  },
  {
    key: 'FOLLOWUP_OVERDUE',
    label: 'Overdue Follow-Up Reminder',
    description: 'Alert sales reps when a promised lead or deal follow-up is overdue.',
    group: 'SALES',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'WHATSAPP'],
    defaultLeadTimeMinutes: 60,
    defaultSubject: 'Overdue follow-up for {{deal.name}}',
    defaultMessage: 'Follow-up on "{{deal.name}}" is overdue. Please reach out to {{contact.name}}.',
  },
  {
    key: 'DEAL_STAGNANT',
    label: 'Stagnant Deal Alert',
    description: 'Flag open deals with no logged activity past their stage threshold.',
    group: 'SALES',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL'],
    defaultLeadTimeMinutes: 1440,
    defaultSubject: 'Stagnant deal alert: {{deal.name}}',
    defaultMessage: 'Deal "{{deal.name}}" has had no activity recently. Review next steps.',
  },
  {
    key: 'DEAL_CLOSING_SOON',
    label: 'Deal Close Date Approaching',
    description: 'Remind deal owners before expected close dates arrive.',
    group: 'SALES',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL'],
    defaultLeadTimeMinutes: 2880,
    defaultSubject: 'Deal closing soon: {{deal.name}}',
    defaultMessage: 'Deal "{{deal.name}}" is scheduled to close on {{deal.closeDate}}.',
  },
  {
    key: 'LEAD_UNASSIGNED',
    label: 'Unassigned / Untouched Lead Alert',
    description: 'Alert managers when a new inbound lead has not been claimed.',
    group: 'SALES',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'WHATSAPP'],
    defaultLeadTimeMinutes: 15,
    defaultSubject: 'Unassigned lead waiting: {{lead.name}}',
    defaultMessage: 'Lead "{{lead.name}}" has been waiting without an owner.',
  },
  {
    key: 'QUOTE_EXPIRING',
    label: 'Quote Expiring Soon',
    description: 'Remind reps and prospects before a sent quote expires.',
    group: 'FINANCE',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'WHATSAPP'],
    defaultLeadTimeMinutes: 1440,
    defaultSubject: 'Quote {{quote.number}} expires soon',
    defaultMessage: 'Quote {{quote.number}} ({{quote.total}}) expires on {{quote.validUntil}}.',
  },
  {
    key: 'INVOICE_DUE',
    label: 'Invoice Due Reminder',
    description: 'Gentle payment reminder before an invoice due date.',
    group: 'FINANCE',
    defaultEnabled: true,
    defaultChannels: ['EMAIL', 'WHATSAPP', 'IN_APP'],
    defaultLeadTimeMinutes: 4320,
    defaultSubject: 'Payment reminder: Invoice {{invoice.number}} due soon',
    defaultMessage: 'Invoice {{invoice.number}} for {{invoice.total}} is due on {{invoice.dueDate}}.',
  },
  {
    key: 'INVOICE_OVERDUE',
    label: 'Invoice Overdue Escalation',
    description: 'Notify finance and account owners when an invoice becomes overdue.',
    group: 'FINANCE',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'WHATSAPP', 'SMS'],
    defaultLeadTimeMinutes: 1440,
    defaultSubject: 'Overdue invoice: {{invoice.number}}',
    defaultMessage: 'Invoice {{invoice.number}} ({{invoice.total}}) is past due since {{invoice.dueDate}}.',
  },
  {
    key: 'SUBSCRIPTION_RENEWAL',
    label: 'Contract / Subscription Renewal',
    description: 'Remind account managers ahead of upcoming contract renewals.',
    group: 'FINANCE',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL'],
    defaultLeadTimeMinutes: 10080,
    defaultSubject: 'Upcoming renewal: {{account.name}}',
    defaultMessage: 'Subscription for {{account.name}} renews on {{subscription.renewalDate}}.',
  },
  {
    key: 'APPROVAL_PENDING',
    label: 'Pending Approval Reminder',
    description: 'Nudge approvers on pending discount, quote, or credit-hold requests.',
    group: 'GOVERNANCE',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'WHATSAPP'],
    defaultLeadTimeMinutes: 240,
    defaultSubject: 'Action needed: Approval pending for {{approval.title}}',
    defaultMessage: 'An approval request ("{{approval.title}}") is waiting for your decision.',
  },
  {
    key: 'SLA_BREACH_WARNING',
    label: 'SLA Breach Warning',
    description: 'Warn ticket and stage owners before an SLA timer breaches.',
    group: 'SUPPORT',
    defaultEnabled: true,
    defaultChannels: ['IN_APP', 'EMAIL', 'SMS'],
    defaultLeadTimeMinutes: 30,
    defaultSubject: 'SLA warning: {{ticket.subject}}',
    defaultMessage: 'SLA deadline for "{{ticket.subject}}" is approaching.',
  },
];

export const REMINDER_KEYS = REMINDER_CATALOG.map((r) => r.key);
const CATALOG_BY_KEY = new Map(REMINDER_CATALOG.map((r) => [r.key, r]));

export interface EffectiveReminderPolicy {
  key: string;
  label: string;
  description: string;
  group: ReminderGroup;
  enabled: boolean;
  channels: NotificationChannel[];
  leadTimeMinutes: number;
  repeatMinutes: number | null;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  quietTimeZone?: string;
  templateId: string | null;
  customSubject: string;
  customMessage: string;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface UpsertReminderPolicyInput {
  enabled?: boolean;
  channels?: NotificationChannel[];
  leadTimeMinutes?: number;
  repeatMinutes?: number | null;
  quietHoursStart?: string | null;
  quietHoursEnd?: string | null;
  quietTimeZone?: string;
  templateId?: string | null;
  customSubject?: string | null;
  customMessage?: string | null;
  updatedBy?: string;
}

const VALID_CHANNELS: ReadonlySet<string> = new Set([
  'IN_APP',
  'EMAIL',
  'SMS',
  'PUSH',
  'WHATSAPP',
]);

function parseHHMM(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Pure check for whether `now` falls inside `[start, end)` quiet hours (local HH:MM).
 * Supports overnight windows such as `22:00` → `07:00`.
 */
export function isWithinQuietHours(
  now: Date,
  quietHoursStart: string | null | undefined,
  quietHoursEnd: string | null | undefined,
  timeZone = 'UTC'
): boolean {
  const start = parseHHMM(quietHoursStart);
  const end = parseHHMM(quietHoursEnd);
  if (start === null || end === null || start === end) return false;
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  });
  const mins = parseHHMM(clock.format(now));
  if (mins === null) throw new Error('Unable to resolve reminder time zone');
  if (start < end) {
    return mins >= start && mins < end;
  }
  // Overnight wrap (e.g., 22:00 .. 07:00)
  return mins >= start || mins < end;
}

/**
 * Computes the exact channels that should fire for a reminder given:
 * - tenant-level ReminderPolicy (if `enabled === false`, returns `[]`)
 * - quiet hours (if active, suppresses push/email/sms/whatsapp, keeping IN_APP only if enabled)
 * - user-level global channel preferences
 * - user-level per-category channel preferences
 */
export function resolveReminderChannels(params: {
  policy: Pick<EffectiveReminderPolicy, 'enabled' | 'channels' | 'quietHoursStart' | 'quietHoursEnd' | 'quietTimeZone'>;
  userGlobalPrefs: EffectivePreferences;
  userCategoryOverrides?: Partial<Record<NotificationChannel, boolean>>;
  now?: Date;
}): NotificationChannel[] {
  const { policy, userGlobalPrefs, userCategoryOverrides = {}, now = new Date() } = params;
  if (!policy.enabled) return [];

  const quiet = isWithinQuietHours(now, policy.quietHoursStart, policy.quietHoursEnd, policy.quietTimeZone);
  const out: NotificationChannel[] = [];

  for (const ch of policy.channels) {
    if (!VALID_CHANNELS.has(ch)) continue;
    if (quiet && ch !== 'IN_APP') continue;
    if (ch !== 'IN_APP' && userGlobalPrefs[ch] === false) continue;
    if (userCategoryOverrides[ch] === false) continue;
    out.push(ch);
  }
  return out;
}

export function renderReminderText(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, key: string) => variables[key] ?? '');
}

export interface ReminderChannelsDispatcher {
  available?: (channel: NotificationChannel) => boolean;
  inApp: {
    send: (input: {
      tenantId: string;
      userId: string;
      type: string;
      title: string;
      body: string;
      entityType?: string;
      entityId?: string;
      actionUrl?: string;
      metadata?: Record<string, unknown>;
      dedupKey?: string;
    }) => Promise<unknown>;
  };
  email: { send: (to: string, subject: string, html: string) => Promise<unknown> };
  whatsapp: { send: (to: string, body: string) => Promise<unknown> };
  sms: { send: (to: string, body: string) => Promise<unknown> };
}

export function createRemindersService(prisma: NotificationPrisma) {
  function mergeWithCatalog(
    entry: ReminderCatalogEntry,
    row?: {
      enabled: boolean;
      channels: string[];
      leadTimeMinutes: number;
      repeatMinutes: number | null;
      quietHoursStart: string | null;
      quietHoursEnd: string | null;
      quietTimeZone?: string;
      templateId: string | null;
      customSubject: string | null;
      customMessage: string | null;
      updatedBy: string | null;
      updatedAt: Date;
    }
  ): EffectiveReminderPolicy {
    const channels = (row?.channels ?? entry.defaultChannels).filter(
      (c): c is NotificationChannel => VALID_CHANNELS.has(c)
    );
    return {
      key: entry.key,
      label: entry.label,
      description: entry.description,
      group: entry.group,
      enabled: row ? row.enabled : entry.defaultEnabled,
      channels,
      leadTimeMinutes: row ? row.leadTimeMinutes : entry.defaultLeadTimeMinutes,
      repeatMinutes: row ? row.repeatMinutes : null,
      quietHoursStart: row ? row.quietHoursStart : null,
      quietHoursEnd: row ? row.quietHoursEnd : null,
      quietTimeZone: row?.quietTimeZone ?? 'UTC',
      templateId: row ? row.templateId : null,
      customSubject: row?.customSubject ?? entry.defaultSubject,
      customMessage: row?.customMessage ?? entry.defaultMessage,
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
    };
  }

  async function listPolicies(tenantId: string): Promise<EffectiveReminderPolicy[]> {
    const rows = await prisma.reminderPolicy.findMany({
      where: { tenantId },
    });
    const byKey = new Map(rows.map((r) => [r.reminderKey, r]));
    return REMINDER_CATALOG.map((entry) => mergeWithCatalog(entry, byKey.get(entry.key)));
  }

  async function getPolicy(tenantId: string, reminderKey: string): Promise<EffectiveReminderPolicy | null> {
    const entry = CATALOG_BY_KEY.get(reminderKey);
    if (!entry) return null;
    const row = await prisma.reminderPolicy.findUnique({
      where: { tenantId_reminderKey: { tenantId, reminderKey } },
    });
    return mergeWithCatalog(entry, row ?? undefined);
  }

  async function upsertPolicy(
    tenantId: string,
    reminderKey: string,
    input: UpsertReminderPolicyInput
  ): Promise<EffectiveReminderPolicy> {
    const entry = CATALOG_BY_KEY.get(reminderKey);
    if (!entry) {
      throw new Error(`Unknown reminder key: ${reminderKey}`);
    }
    const existing = await prisma.reminderPolicy.findUnique({
      where: { tenantId_reminderKey: { tenantId, reminderKey } },
    });
    const merged = mergeWithCatalog(entry, existing ?? undefined);
    const nextChannels = input.channels
      ? input.channels.filter((c): c is NotificationChannel => VALID_CHANNELS.has(c))
      : merged.channels;

    const saved = await prisma.reminderPolicy.upsert({
      where: { tenantId_reminderKey: { tenantId, reminderKey } },
      create: {
        tenantId,
        reminderKey,
        enabled: input.enabled ?? merged.enabled,
        channels: nextChannels,
        leadTimeMinutes: input.leadTimeMinutes ?? merged.leadTimeMinutes,
        repeatMinutes: input.repeatMinutes !== undefined ? input.repeatMinutes : merged.repeatMinutes,
        quietHoursStart: input.quietHoursStart !== undefined ? input.quietHoursStart : merged.quietHoursStart,
        quietTimeZone: input.quietTimeZone ?? merged.quietTimeZone,
        quietHoursEnd: input.quietHoursEnd !== undefined ? input.quietHoursEnd : merged.quietHoursEnd,
        templateId: input.templateId !== undefined ? input.templateId : merged.templateId,
        customSubject: input.customSubject !== undefined ? input.customSubject : merged.customSubject,
        customMessage: input.customMessage !== undefined ? input.customMessage : merged.customMessage,
        updatedBy: input.updatedBy ?? null,
      },
      update: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.channels !== undefined ? { channels: nextChannels } : {}),
        ...(input.leadTimeMinutes !== undefined ? { leadTimeMinutes: input.leadTimeMinutes } : {}),
        ...(input.repeatMinutes !== undefined ? { repeatMinutes: input.repeatMinutes } : {}),
        ...(input.quietHoursStart !== undefined ? { quietHoursStart: input.quietHoursStart } : {}),
        ...(input.quietTimeZone !== undefined ? { quietTimeZone: input.quietTimeZone } : {}),
        ...(input.quietHoursEnd !== undefined ? { quietHoursEnd: input.quietHoursEnd } : {}),
        ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
        ...(input.customSubject !== undefined ? { customSubject: input.customSubject } : {}),
        ...(input.customMessage !== undefined ? { customMessage: input.customMessage } : {}),
        ...(input.updatedBy !== undefined ? { updatedBy: input.updatedBy } : {}),
      },
    });
    return mergeWithCatalog(entry, saved);
  }

  async function setAllEnabled(
    tenantId: string,
    enabled: boolean,
    updatedBy?: string
  ): Promise<EffectiveReminderPolicy[]> {
    for (const entry of REMINDER_CATALOG) {
      await upsertPolicy(tenantId, entry.key, { enabled, updatedBy });
    }
    return listPolicies(tenantId);
  }

  async function getCategoryPreferences(
    tenantId: string,
    userId: string
  ): Promise<Record<string, Partial<Record<NotificationChannel, boolean>>>> {
    const rows = await prisma.notificationCategoryPreference.findMany({
      where: { tenantId, userId },
      select: { category: true, channel: true, enabled: true },
    });
    const out: Record<string, Partial<Record<NotificationChannel, boolean>>> = {};
    for (const row of rows) {
      if (!out[row.category]) out[row.category] = {};
      out[row.category][row.channel] = row.enabled;
    }
    return out;
  }

  async function setCategoryPreference(
    tenantId: string,
    userId: string,
    category: string,
    channel: NotificationChannel,
    enabled: boolean
  ): Promise<Record<string, Partial<Record<NotificationChannel, boolean>>>> {
    await prisma.notificationCategoryPreference.upsert({
      where: { tenantId_userId_category_channel: { tenantId, userId, category, channel } },
      create: { tenantId, userId, category, channel, enabled },
      update: { enabled },
    });
    return getCategoryPreferences(tenantId, userId);
  }

  async function dispatchReminder(params: {
    tenantId: string;
    userId: string;
    reminderKey: string;
    variables?: Record<string, string>;
    recipientEmail?: string;
    recipientPhone?: string;
    entityType?: string;
    entityId?: string;
    actionUrl?: string;
    userGlobalPrefs: EffectivePreferences;
    dispatcher: ReminderChannelsDispatcher;
    dedupKey?: string;
    now?: Date;
  }): Promise<{ delivered: NotificationChannel[]; skippedReason?: string }> {
    const policy = await getPolicy(params.tenantId, params.reminderKey);
    if (!policy) {
      return { delivered: [], skippedReason: 'UNKNOWN_REMINDER_KEY' };
    }
    if (!policy.enabled) {
      return { delivered: [], skippedReason: 'POLICY_DISABLED' };
    }

    const catPrefs = await getCategoryPreferences(params.tenantId, params.userId);
    const channels = resolveReminderChannels({
      policy,
      userGlobalPrefs: params.userGlobalPrefs,
      userCategoryOverrides: catPrefs[params.reminderKey],
      now: params.now,
    });

    if (channels.length === 0) {
      return { delivered: [], skippedReason: 'NO_ACTIVE_CHANNELS' };
    }

    const vars = params.variables ?? {};
    const subject = renderReminderText(policy.customSubject, vars);
    const body = renderReminderText(policy.customMessage, vars);
    const delivered: NotificationChannel[] = [];

    for (const ch of channels) {
      if (ch !== 'IN_APP' && params.dispatcher.available && !params.dispatcher.available(ch)) continue;
      if (ch === 'IN_APP') {
        await params.dispatcher.inApp.send({
          tenantId: params.tenantId,
          userId: params.userId,
          type: `REMINDER_${policy.key}`,
          title: subject,
          body,
          entityType: params.entityType,
          entityId: params.entityId,
          actionUrl: params.actionUrl,
          metadata: { reminderKey: policy.key, group: policy.group },
          dedupKey: params.dedupKey,
        });
        delivered.push('IN_APP');
      } else if (ch === 'EMAIL' && params.recipientEmail) {
        await params.dispatcher.email.send(
          params.recipientEmail,
          subject,
          `<p>${body.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`
        );
        delivered.push('EMAIL');
      } else if (ch === 'WHATSAPP' && params.recipientPhone) {
        await params.dispatcher.whatsapp.send(params.recipientPhone, `${subject}\n${body}`);
        delivered.push('WHATSAPP');
      } else if (ch === 'SMS' && params.recipientPhone) {
        await params.dispatcher.sms.send(params.recipientPhone, `${subject}: ${body}`.slice(0, 160));
        delivered.push('SMS');
      }
    }

    return { delivered };
  }

  return {
    listPolicies,
    getPolicy,
    upsertPolicy,
    setAllEnabled,
    getCategoryPreferences,
    setCategoryPreference,
    dispatchReminder,
  };
}

export type RemindersService = ReturnType<typeof createRemindersService>;
