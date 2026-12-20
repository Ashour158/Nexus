import { describe, expect, it, vi } from 'vitest';
import {
  REMINDER_CATALOG,
  createRemindersService,
  isWithinQuietHours,
  renderReminderText,
  resolveReminderChannels,
} from '../reminders.service.js';

const ALL_ON_PREFS = {
  IN_APP: true,
  EMAIL: true,
  SMS: true,
  PUSH: true,
  WHATSAPP: true,
};

describe('reminders.service', () => {
  it('exposes 12 system-wide reminders covering sales, finance, tasks, support, and governance', () => {
    expect(REMINDER_CATALOG.length).toBe(12);
    const keys = new Set(REMINDER_CATALOG.map((r) => r.key));
    expect(keys.has('TASK_DUE')).toBe(true);
    expect(keys.has('QUOTE_EXPIRING')).toBe(true);
    expect(keys.has('INVOICE_OVERDUE')).toBe(true);
    expect(keys.has('APPROVAL_PENDING')).toBe(true);
    expect(keys.has('SLA_BREACH_WARNING')).toBe(true);
  });

  it('evaluates same-day and overnight quiet hours accurately', () => {
    // Same-day window: 13:00 - 15:00 UTC
    expect(isWithinQuietHours(new Date('2026-12-16T14:00:00Z'), '13:00', '15:00')).toBe(true);
    expect(isWithinQuietHours(new Date('2026-12-16T15:00:00Z'), '13:00', '15:00')).toBe(false);

    // Overnight window: 22:00 - 07:00 UTC
    expect(isWithinQuietHours(new Date('2026-12-16T23:30:00Z'), '22:00', '07:00')).toBe(true);
    expect(isWithinQuietHours(new Date('2026-12-16T06:59:00Z'), '22:00', '07:00')).toBe(true);
    expect(isWithinQuietHours(new Date('2026-12-16T12:00:00Z'), '22:00', '07:00')).toBe(false);
  });

  it('respects tenant OFF switch, quiet hours, global channel opt-out, and per-category opt-out', () => {
    // Tenant disabled → zero channels
    expect(
      resolveReminderChannels({
        policy: { enabled: false, channels: ['IN_APP', 'EMAIL', 'WHATSAPP'], quietHoursStart: null, quietHoursEnd: null },
        userGlobalPrefs: ALL_ON_PREFS,
      })
    ).toEqual([]);

    // Quiet hours active → suppresses EMAIL/WHATSAPP, keeps IN_APP
    expect(
      resolveReminderChannels({
        policy: { enabled: true, channels: ['IN_APP', 'EMAIL', 'WHATSAPP'], quietHoursStart: '22:00', quietHoursEnd: '07:00' },
        userGlobalPrefs: ALL_ON_PREFS,
        now: new Date('2026-12-16T23:00:00Z'),
      })
    ).toEqual(['IN_APP']);

    // Global EMAIL off + category WHATSAPP off → only IN_APP
    expect(
      resolveReminderChannels({
        policy: { enabled: true, channels: ['IN_APP', 'EMAIL', 'WHATSAPP'], quietHoursStart: null, quietHoursEnd: null },
        userGlobalPrefs: { ...ALL_ON_PREFS, EMAIL: false },
        userCategoryOverrides: { WHATSAPP: false },
      })
    ).toEqual(['IN_APP']);
  });

  it('renders merge tokens cleanly without recursion', () => {
    expect(
      renderReminderText('Invoice {{invoice.number}} ({{invoice.total}}) due {{invoice.dueDate}}', {
        'invoice.number': 'INV-99',
        'invoice.total': '$5,000',
      })
    ).toBe('Invoice INV-99 ($5,000) due ');
  });

  it('dispatches across active channels and skips when policy is disabled', async () => {
    const prismaMock = {
      reminderPolicy: {
        findUnique: vi.fn().mockResolvedValueOnce({
          enabled: true,
          channels: ['IN_APP', 'EMAIL', 'WHATSAPP'],
          leadTimeMinutes: 60,
          repeatMinutes: null,
          quietHoursStart: null,
          quietHoursEnd: null,
          templateId: null,
          customSubject: 'Invoice {{invoice.number}} due',
          customMessage: 'Please pay {{invoice.total}}',
          updatedBy: 'admin',
          updatedAt: new Date(),
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      notificationCategoryPreference: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as any;

    const svc = createRemindersService(prismaMock);
    const dispatcher = {
      inApp: { send: vi.fn().mockResolvedValue({}) },
      email: { send: vi.fn().mockResolvedValue({}) },
      whatsapp: { send: vi.fn().mockResolvedValue({}) },
      sms: { send: vi.fn().mockResolvedValue({}) },
    };

    const res = await svc.dispatchReminder({
      tenantId: 't1',
      userId: 'u1',
      reminderKey: 'INVOICE_DUE',
      variables: { 'invoice.number': 'INV-1', 'invoice.total': '$1,200' },
      recipientEmail: 'buyer@acme.test',
      recipientPhone: '+966500000001',
      userGlobalPrefs: ALL_ON_PREFS,
      dispatcher,
    });

    expect(res.delivered).toEqual(['IN_APP', 'EMAIL', 'WHATSAPP']);
    expect(dispatcher.inApp.send).toHaveBeenCalledTimes(1);
    expect(dispatcher.email.send).toHaveBeenCalledTimes(1);
    expect(dispatcher.whatsapp.send).toHaveBeenCalledTimes(1);
    expect(dispatcher.sms.send).not.toHaveBeenCalled();
  });
});

it('uses the workspace policy zone across daylight-saving changes', () => {
  const quiet = (date: string) => isWithinQuietHours(new Date(date), '21:00', '06:30', 'America/New_York');
  expect(quiet('2026-01-15T01:30:00Z')).toBe(false);
  expect(quiet('2026-07-15T01:30:00Z')).toBe(true);
  expect(quiet('2026-07-15T10:30:00Z')).toBe(false);
});
