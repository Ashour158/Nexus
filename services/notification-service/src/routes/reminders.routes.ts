import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, NotFoundError, ValidationError } from '@nexus/service-utils';
import { NOTIFICATION_CHANNELS, type PreferencesService } from '../services/preferences.service.js';
import {
  REMINDER_KEYS,
  type ReminderChannelsDispatcher,
  type RemindersService,
} from '../services/reminders.service.js';

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

const UpsertPolicySchema = z.object({
  enabled: z.boolean().optional(),
  channels: z.array(z.enum(NOTIFICATION_CHANNELS)).min(0).max(5).optional(),
  leadTimeMinutes: z.number().int().min(0).max(43200).optional(),
  repeatMinutes: z.number().int().min(5).max(43200).nullable().optional(),
  quietTimeZone: z.string().trim().min(1).max(80).refine(zone => {
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; }
    catch { return false; }
  }, 'Use a valid time zone such as Africa/Cairo').optional(),
  quietHoursStart: z.string().regex(HHMM_REGEX).nullable().optional(),
  quietHoursEnd: z.string().regex(HHMM_REGEX).nullable().optional(),
  templateId: z.string().max(120).nullable().optional(),
  customSubject: z.string().max(240).nullable().optional(),
  customMessage: z.string().max(2000).nullable().optional(),
});

const MasterToggleSchema = z.object({
  enabled: z.boolean(),
});

const CategoryPrefSchema = z.object({
  category: z.string().min(1).max(80),
  channel: z.enum(NOTIFICATION_CHANNELS),
  enabled: z.boolean(),
});

const TestDispatchSchema = z.object({
  recipientEmail: z.string().email().optional(),
  recipientPhone: z.string().min(6).max(32).optional(),
  variables: z.record(z.string(), z.string()).optional(),
});

export async function registerRemindersRoutes(
  app: FastifyInstance,
  reminders: RemindersService,
  prefs: PreferencesService,
  dispatcher: ReminderChannelsDispatcher
): Promise<void> {
  await app.register(
    async (r) => {
      // List all 12 system reminder policies merged with tenant overrides
      r.get('/notifications/reminders', async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const data = await reminders.listPolicies(jwt.tenantId);
        return reply.send({ success: true, data });
      });

      // Master ON/OFF toggle for all system reminders in the tenant
      r.put('/notifications/reminders/master', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const parsed = MasterToggleSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid master toggle payload', parsed.error.flatten());
        }
        const jwt = request.user as JwtPayload;
        const data = await reminders.setAllEnabled(jwt.tenantId, parsed.data.enabled, jwt.sub);
        return reply.send({ success: true, data });
      });

      // Update a specific reminder policy (ON/OFF, channels, timing, quiet hours, custom text)
      r.put<{ Params: { key: string } }>('/notifications/reminders/:key', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { key } = request.params;
        if (!REMINDER_KEYS.includes(key)) {
          throw new NotFoundError('ReminderPolicy', key);
        }
        const parsed = UpsertPolicySchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid reminder policy', parsed.error.flatten());
        }
        const jwt = request.user as JwtPayload;
        const data = await reminders.upsertPolicy(jwt.tenantId, key, {
          ...parsed.data,
          updatedBy: jwt.sub,
        });
        return reply.send({ success: true, data });
      });

      // Trigger a test reminder dispatch across active channels
      r.post<{ Params: { key: string } }>('/notifications/reminders/:key/test', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { key } = request.params;
        if (!REMINDER_KEYS.includes(key)) {
          throw new NotFoundError('ReminderPolicy', key);
        }
        const parsed = TestDispatchSchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          throw new ValidationError('Invalid test dispatch payload', parsed.error.flatten());
        }
        const jwt = request.user as JwtPayload;
        const userGlobalPrefs = await prefs.getEffectivePreferences(jwt.tenantId, jwt.sub);
        const result = await reminders.dispatchReminder({
          tenantId: jwt.tenantId,
          userId: jwt.sub,
          reminderKey: key,
          variables: {
            'task.title': 'Sample Follow-Up Task',
            'task.dueAt': new Date(Date.now() + 3600_000).toISOString(),
            'meeting.title': 'Executive Demo Call',
            leadTime: '30',
            'deal.name': 'Enterprise Expansion Deal',
            'deal.closeDate': new Date(Date.now() + 86400_000 * 3).toISOString().slice(0, 10),
            'contact.name': 'Alex Morgan',
            'lead.name': 'Acme Corp Inquiry',
            'quote.number': 'Q-2026-0042',
            'quote.total': '$24,500',
            'quote.validUntil': new Date(Date.now() + 86400_000 * 2).toISOString().slice(0, 10),
            'invoice.number': 'INV-2026-0108',
            'invoice.total': '$18,000',
            'invoice.dueDate': new Date(Date.now() + 86400_000 * 3).toISOString().slice(0, 10),
            'account.name': 'Acme Industries',
            'subscription.renewalDate': new Date(Date.now() + 86400_000 * 7).toISOString().slice(0, 10),
            'approval.title': '15% Margin Discount Request',
            'ticket.subject': 'Production API Latency',
            ...(parsed.data.variables ?? {}),
          },
          recipientEmail: parsed.data.recipientEmail ?? jwt.email,
          recipientPhone: parsed.data.recipientPhone,
          userGlobalPrefs,
          dispatcher,
        });
        return reply.send({ success: true, data: result });
      });

      // Per-user, per-category channel opt-in/opt-out matrix
      r.get('/notifications/categories', async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const data = await reminders.getCategoryPreferences(jwt.tenantId, jwt.sub);
        return reply.send({ success: true, data });
      });

      r.put('/notifications/categories', async (request, reply) => {
        const parsed = CategoryPrefSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid category preference', parsed.error.flatten());
        }
        const jwt = request.user as JwtPayload;
        const data = await reminders.setCategoryPreference(
          jwt.tenantId,
          jwt.sub,
          parsed.data.category,
          parsed.data.channel,
          parsed.data.enabled
        );
        return reply.send({ success: true, data });
      });
    },
    { prefix: '/api/v1' }
  );
}
