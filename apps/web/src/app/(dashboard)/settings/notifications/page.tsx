'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Clock,
  Mail,
  MessageCircle,
  MessageSquare,
  Power,
  Send,
  Sliders,
  Smartphone,
} from 'lucide-react';
import {
  NOTIFICATION_CHANNELS,
  type NotificationChannel,
  useNotificationPreferences,
  useUpdateNotificationPreference,
} from '@/hooks/use-notification-preferences';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';

type ReminderGroup = 'SALES' | 'FINANCE' | 'TASKS' | 'SUPPORT' | 'GOVERNANCE';

interface ReminderPolicy {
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
}

const CHANNEL_META: Record<
  NotificationChannel,
  { label: string; short: string; description: string; icon: typeof Bell; locked?: boolean }
> = {
  IN_APP: {
    label: 'In-app',
    short: 'In-App',
    description: 'Show notifications in the bell menu. Always on.',
    icon: Bell,
    locked: true,
  },
  EMAIL: {
    label: 'Email',
    short: 'Email',
    description: 'Deal, lead, quote, invoice, and reminder emails.',
    icon: Mail,
  },
  WHATSAPP: {
    label: 'WhatsApp',
    short: 'WhatsApp',
    description: 'Instant reminders and alerts delivered over WhatsApp.',
    icon: MessageCircle,
  },
  SMS: {
    label: 'SMS',
    short: 'SMS',
    description: 'Text messages to your phone for time-sensitive alerts.',
    icon: MessageSquare,
  },
  PUSH: {
    label: 'Push',
    short: 'Push',
    description: 'Push notifications to registered web & mobile devices.',
    icon: Smartphone,
  },
};

const LEAD_TIME_OPTIONS = [
  { value: 15, label: '15 min before' },
  { value: 30, label: '30 min before' },
  { value: 60, label: '1 hour before' },
  { value: 240, label: '4 hours before' },
  { value: 1440, label: '24 hours before' },
  { value: 2880, label: '2 days before' },
  { value: 4320, label: '3 days before' },
  { value: 10080, label: '7 days before' },
];

const REMINDER_CHANNELS: NotificationChannel[] = ['IN_APP', 'EMAIL', 'WHATSAPP', 'SMS'];

const GROUP_LABELS: Record<ReminderGroup, string> = {
  SALES: 'Sales & Pipeline',
  FINANCE: 'Quotes, Invoices & Renewals',
  TASKS: 'Tasks & Meetings',
  GOVERNANCE: 'Approvals & Governance',
  SUPPORT: 'Support & SLA',
};

function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label?: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors ${
        checked ? 'bg-primary' : 'bg-surface-container-highest'
      } ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
    >
      <span
        className={`inline-block h-5 w-5 transform rounded-full bg-surface shadow transition-transform ${
          checked ? 'translate-x-5' : 'translate-x-1'
        }`}
      />
    </button>
  );
}

export default function NotificationSettingsPage() {
  const canManage = useAuthStore(s => s.hasPermission('settings:update'));
  const accessToken = useAuthStore((s) => s.accessToken);
  const { data: prefs, isLoading } = useNotificationPreferences();
  const update = useUpdateNotificationPreference();

  const [activeTab, setActiveTab] = useState<'reminders' | 'channels' | 'personal'>(canManage ? 'reminders' : 'personal');
  const [policies, setPolicies] = useState<ReminderPolicy[]>([]);
  const [loadingPolicies, setLoadingPolicies] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState<'ALL' | ReminderGroup>('ALL');
  const [catPrefs, setCatPrefs] = useState<Record<string, Partial<Record<NotificationChannel, boolean>>>>({});

  const authHeaders = useCallback((): Record<string, string> => {
    return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
  }, [accessToken]);

  const loadReminders = useCallback(async () => {
    setLoadingPolicies(true);
    try {
      const [remRes, catRes] = await Promise.all([
        fetch('/api/notifications/reminders', { headers: authHeaders(), cache: 'no-store' }),
        fetch('/api/notifications/categories', { headers: authHeaders(), cache: 'no-store' }),
      ]);
      if (remRes.ok) {
        const json = (await remRes.json()) as { data?: ReminderPolicy[] };
        if (Array.isArray(json.data)) setPolicies(json.data);
      }
      if (catRes.ok) {
        const json = (await catRes.json()) as {
          data?: Record<string, Partial<Record<NotificationChannel, boolean>>>;
        };
        if (json.data) setCatPrefs(json.data);
      }
    } catch {
      // ignore transient network errors
    } finally {
      setLoadingPolicies(false);
    }
  }, [authHeaders]);

  useEffect(() => {
    void loadReminders();
  }, [loadReminders]);

  async function updatePolicy(key: string, patch: Partial<ReminderPolicy>) {
    setSavingKey(key);
    setPolicies((prev) => prev.map((p) => (p.key === key ? { ...p, ...patch } : p)));
    try {
      const res = await fetch(`/api/notifications/reminders/${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data?: ReminderPolicy };
      if (json.data) {
        setPolicies((prev) => prev.map((p) => (p.key === key ? json.data! : p)));
      }
      notify.success('Reminder policy updated');
    } catch (err) {
      notify.error('Failed to update reminder', err instanceof Error ? err.message : undefined);
      void loadReminders();
    } finally {
      setSavingKey(null);
    }
  }

  async function setAllReminders(enabled: boolean) {
    setSavingKey('__MASTER__');
    try {
      const res = await fetch('/api/notifications/reminders/master', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data?: ReminderPolicy[] };
      if (Array.isArray(json.data)) setPolicies(json.data);
      notify.success(enabled ? 'All system reminders enabled' : 'All system reminders paused');
    } catch (err) {
      notify.error('Failed to update master toggle', err instanceof Error ? err.message : undefined);
    } finally {
      setSavingKey(null);
    }
  }

  async function testReminder(key: string) {
    setTestingKey(key);
    try {
      const res = await fetch(`/api/notifications/reminders/${key}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as { data?: { delivered?: string[]; skippedReason?: string } };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (json.data?.delivered?.length) {
        notify.success(`Test reminder delivered via: ${json.data.delivered.join(', ')}`);
      } else {
        notify.success(`Test skipped (${json.data?.skippedReason ?? 'disabled'})`);
      }
    } catch (err) {
      notify.error('Test reminder failed', err instanceof Error ? err.message : undefined);
    } finally {
      setTestingKey(null);
    }
  }

  async function togglePersonalCategory(category: string, channel: NotificationChannel, enabled: boolean) {
    setCatPrefs((prev) => ({
      ...prev,
      [category]: { ...(prev[category] ?? {}), [channel]: enabled },
    }));
    try {
      const res = await fetch('/api/notifications/categories', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ category, channel, enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      notify.success('Personal preference saved');
    } catch {
      notify.error('Failed to save preference');
      void loadReminders();
    }
  }

  const enabledCount = policies.filter((p) => p.enabled).length;
  const visiblePolicies =
    groupFilter === 'ALL' ? policies : policies.filter((p) => p.group === groupFilter);

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-on-surface">Notifications &amp; System Reminders</h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            {canManage ? 'Manage workspace reminders and your notification preferences.' : 'Choose how you receive notifications.'}
          </p>
        </div>
        {canManage && <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={savingKey === '__MASTER__'}
            onClick={() => void setAllReminders(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-xs font-semibold text-on-surface hover:bg-surface-container-high"
          >
            <Power className="h-3.5 w-3.5 text-success" /> Enable All ({policies.length})
          </button>
          <button
            type="button"
            disabled={savingKey === '__MASTER__'}
            onClick={() => void setAllReminders(false)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-xs font-semibold text-on-surface-variant hover:bg-surface-container-high"
          >
            <Power className="h-3.5 w-3.5 text-error" /> Turn All Off
          </button>
        </div>}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-outline-variant">
        {[
          { id: 'reminders' as const, label: `System Reminders (${enabledCount}/${policies.length})`, icon: Clock },
          { id: 'channels' as const, label: 'My Channels', icon: Bell },
          { id: 'personal' as const, label: 'My Event Matrix', icon: Sliders },
        ].filter(tab => canManage || tab.id !== 'reminders').map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition-colors ${
                active
                  ? 'border-primary text-primary'
                  : 'border-transparent text-on-surface-variant hover:text-on-surface'
              }`}
            >
              <Icon className="h-4 w-4" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab 1: System Reminders (Mail & Messaging) */}
      {canManage && activeTab === 'reminders' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {(['ALL', 'SALES', 'FINANCE', 'TASKS', 'GOVERNANCE', 'SUPPORT'] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => setGroupFilter(g)}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                  groupFilter === g
                    ? 'bg-primary text-on-primary'
                    : 'bg-surface-container-high text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {g === 'ALL' ? 'All Modules' : GROUP_LABELS[g]}
              </button>
            ))}
          </div>

          {loadingPolicies ? (
            <div className="flex h-48 items-center justify-center rounded-2xl border border-outline-variant bg-surface">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            </div>
          ) : (
            <div className="space-y-3">
              {visiblePolicies.map((policy) => {
                const expanded = expandedKey === policy.key;
                const isSaving = savingKey === policy.key;
                return (
                  <div
                    key={policy.key}
                    className={`rounded-2xl border transition-colors ${
                      policy.enabled
                        ? 'border-outline-variant bg-surface'
                        : 'border-outline-variant/60 bg-surface-container-low/50 opacity-80'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-on-surface">{policy.label}</span>
                          <span className="rounded-full bg-surface-container-high px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                            {GROUP_LABELS[policy.group]}
                          </span>
                        </div>
                        <p className="mt-0.5 text-xs text-on-surface-variant">{policy.description}</p>

                        {/* Channel pills */}
                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                          {REMINDER_CHANNELS.map((ch) => {
                            const active = policy.channels.includes(ch);
                            return (
                              <button
                                key={ch}
                                type="button"
                                disabled={!policy.enabled || isSaving}
                                onClick={() => {
                                  const next = active
                                    ? policy.channels.filter((c) => c !== ch)
                                    : [...policy.channels, ch];
                                  void updatePolicy(policy.key, { channels: next });
                                }}
                                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                  active
                                    ? 'border-primary/40 bg-primary-container text-primary'
                                    : 'border-outline-variant bg-surface text-on-surface-variant'
                                } disabled:opacity-50`}
                              >
                                {CHANNEL_META[ch].short}
                              </button>
                            );
                          })}
                          <select
                            aria-label={`Timing for ${policy.label}`}
                            disabled={!policy.enabled || isSaving}
                            value={policy.leadTimeMinutes}
                            onChange={(e) =>
                              void updatePolicy(policy.key, { leadTimeMinutes: Number(e.target.value) })
                            }
                            className="ms-1 rounded-md border border-outline-variant bg-surface px-2 py-0.5 text-[11px] text-on-surface"
                          >
                            {LEAD_TIME_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setExpandedKey(expanded ? null : policy.key)}
                          className="rounded-lg border border-outline-variant px-2.5 py-1 text-xs font-medium text-on-surface-variant hover:bg-surface-container-high"
                        >
                          {expanded ? 'Hide' : 'Customize'}
                        </button>
                        <button
                          type="button"
                          disabled={!policy.enabled || testingKey === policy.key}
                          onClick={() => void testReminder(policy.key)}
                          className="inline-flex items-center gap-1 rounded-lg border border-outline-variant px-2.5 py-1 text-xs font-medium text-primary hover:bg-primary-container/40 disabled:opacity-40"
                        >
                          <Send className="h-3 w-3" />
                          {testingKey === policy.key ? 'Sending…' : 'Test'}
                        </button>
                        <Toggle
                          checked={policy.enabled}
                          disabled={isSaving}
                          label={`Toggle ${policy.label}`}
                          onChange={(next) => void updatePolicy(policy.key, { enabled: next })}
                        />
                      </div>
                    </div>

                    {expanded && (
                      <div className="grid gap-3 border-t border-outline-variant/70 bg-surface-container-low/40 px-5 py-4 md:grid-cols-2">
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] font-semibold uppercase text-on-surface-variant">
                            Subject / Title Template
                          </span>
                          <input
                            value={policy.customSubject}
                            onChange={(e) =>
                              setPolicies((prev) =>
                                prev.map((p) => (p.key === policy.key ? { ...p, customSubject: e.target.value } : p))
                              )
                            }
                            className="rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-sm"
                          />
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] font-semibold uppercase text-on-surface-variant">
                            Quiet hours time zone
                          </span>
                          <input
                            value={policy.quietTimeZone ?? 'UTC'}
                            placeholder="Africa/Cairo"
                            onChange={e => setPolicies(prev => prev.map(p =>
                              p.key === policy.key ? { ...p, quietTimeZone: e.target.value } : p
                            ))}
                            className="rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-sm"
                          />
                          <span className="text-xs text-on-surface-variant">Use a region and city such as Africa/Cairo. In-app reminders remain visible.</span>
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] font-semibold uppercase text-on-surface-variant">
                              Quiet hours start
                            </span>
                            <input
                              type="time"
                              value={policy.quietHoursStart ?? ''}
                              onChange={(e) =>
                                setPolicies((prev) =>
                                  prev.map((p) =>
                                    p.key === policy.key ? { ...p, quietHoursStart: e.target.value || null } : p
                                  )
                                )
                              }
                              className="rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-sm"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] font-semibold uppercase text-on-surface-variant">
                              Quiet hours end
                            </span>
                            <input
                              type="time"
                              value={policy.quietHoursEnd ?? ''}
                              onChange={(e) =>
                                setPolicies((prev) =>
                                  prev.map((p) =>
                                    p.key === policy.key ? { ...p, quietHoursEnd: e.target.value || null } : p
                                  )
                                )
                              }
                              className="rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-sm"
                            />
                          </label>
                        </div>
                        <label className="flex flex-col gap-1 md:col-span-2">
                          <span className="text-[11px] font-semibold uppercase text-on-surface-variant">
                            Message Body (supports {'{{merge.tokens}}'})
                          </span>
                          <textarea
                            rows={2}
                            value={policy.customMessage}
                            onChange={(e) =>
                              setPolicies((prev) =>
                                prev.map((p) => (p.key === policy.key ? { ...p, customMessage: e.target.value } : p))
                              )
                            }
                            className="rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-sm"
                          />
                        </label>
                        <div className="flex justify-end md:col-span-2">
                          <button
                            type="button"
                            disabled={isSaving}
                            onClick={() =>
                              void updatePolicy(policy.key, {
                                customSubject: policy.customSubject,
                                customMessage: policy.customMessage,
                                quietHoursStart: policy.quietHoursStart,
                                quietHoursEnd: policy.quietHoursEnd,
                                quietTimeZone: policy.quietTimeZone?.trim() || 'UTC',
                              })
                            }
                            className="rounded-lg bg-primary px-4 py-1.5 text-xs font-semibold text-on-primary hover:opacity-90"
                          >
                            Save Customizations
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Global Channel Preferences */}
      {activeTab === 'channels' && (
        <div className="overflow-hidden rounded-2xl border border-outline-variant bg-surface shadow-sm">
          {isLoading || !prefs ? (
            <div className="flex h-48 items-center justify-center">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            </div>
          ) : (
            <ul className="divide-y divide-outline-variant">
              {NOTIFICATION_CHANNELS.map((channel) => {
                const meta = CHANNEL_META[channel];
                const Icon = meta.icon;
                const enabled = meta.locked ? true : prefs[channel];
                return (
                  <li key={channel} className="flex items-center justify-between gap-4 px-6 py-4">
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary-container text-primary">
                        <Icon className="h-5 w-5" />
                      </div>
                      <div>
                        <p className="text-sm font-semibold text-on-surface">
                          {meta.label}
                          {meta.locked && (
                            <span className="ms-2 rounded-full bg-surface-container-high px-2 py-0.5 text-xs font-normal text-on-surface-variant">
                              Always on
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-on-surface-variant">{meta.description}</p>
                      </div>
                    </div>
                    <Toggle
                      checked={enabled}
                      disabled={meta.locked || update.isPending}
                      label={`Toggle ${meta.label} channel`}
                      onChange={(next) => update.mutate({ channel, enabled: next })}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Tab 3: Per-Event Personal Opt-In/Out Matrix */}
      {activeTab === 'personal' && (
        <div className="overflow-x-auto rounded-2xl border border-outline-variant bg-surface shadow-sm">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-outline-variant bg-surface-container-low text-xs uppercase text-on-surface-variant">
              <tr>
                <th className="px-4 py-3">Event / Reminder</th>
                {(['EMAIL', 'WHATSAPP', 'SMS'] as NotificationChannel[]).map((ch) => (
                  <th key={ch} className="px-4 py-3 text-center">
                    {CHANNEL_META[ch].short}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {policies.map((p) => (
                <tr key={p.key}>
                  <td className="px-4 py-3">
                    <div className="font-medium text-on-surface">{p.label}</div>
                    <div className="text-xs text-on-surface-variant">{p.description}</div>
                  </td>
                  {(['EMAIL', 'WHATSAPP', 'SMS'] as NotificationChannel[]).map((ch) => {
                    const checked = catPrefs[p.key]?.[ch] ?? true;
                    return (
                      <td key={ch} className="px-4 py-3 text-center">
                        <Toggle
                          checked={checked}
                          label={`${p.label} via ${ch}`}
                          onChange={(next) => void togglePersonalCategory(p.key, ch, next)}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
