'use client';

import { useRouter } from 'next/navigation';
import { directionFor, LOCALE_COOKIE, resolveLocale } from '@/i18n/config';
import { useI18n } from '@/i18n/provider';
import { currencies, withSaved } from '@/lib/profile-options';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { User, Users, Plug, Bell, Shield, Globe, Key, Loader2, ArrowUpRight } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';

import { useUsers, useRoles, useSendInvitation } from '@/hooks/use-users';
import { useProfile, useUpdateProfile } from '@/hooks/use-profile';
import { useNotificationSettings, useUpdateNotificationSettings } from '@/hooks/use-notification-settings';
import { useMfaStatus, useSetupMfa, useEnableMfa, useDisableMfa } from '@/hooks/use-security';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { useAuthStore } from '@/stores/auth.store';

type Tab = 'profile' | 'team' | 'integrations' | 'notifications' | 'security' | 'localization' | 'api';

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: 'profile',       label: 'Profile',       icon: <User className="w-4 h-4" /> },
  { id: 'team',          label: 'Team',           icon: <Users className="w-4 h-4" /> },
  { id: 'notifications', label: 'Notifications',  icon: <Bell className="w-4 h-4" /> },
  { id: 'security',      label: 'Security',       icon: <Shield className="w-4 h-4" /> },
  { id: 'integrations',  label: 'Integrations',   icon: <Plug className="w-4 h-4" /> },
  { id: 'localization',  label: 'Localization',   icon: <Globe className="w-4 h-4" /> },
  { id: 'api',           label: 'API Keys',       icon: <Key className="w-4 h-4" /> },
];

/* ── shared primitives ─────────────────────────────────────────────────────── */
function SectionCard({ title, description, children }: {
  title: string; description?: string; children: React.ReactNode;
}) {
  return (
    <div className="bg-surface rounded-xl border border-outline-variant p-6 space-y-4">
      <div>
        <h3 className="text-base font-semibold text-on-surface">{title}</h3>
        {description && <p className="mt-0.5 text-sm text-on-surface-variant">{description}</p>}
      </div>
      {children}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm font-medium text-on-surface">{label}</span>
      {children}
      {hint && <p className="text-xs text-on-surface-variant">{hint}</p>}
    </label>
  );
}

function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`w-full rounded-lg border border-outline-variant px-3 py-2 text-sm text-on-surface placeholder-on-surface-variant/60
        focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition ${className ?? ''}`}
    />
  );
}

function SaveButton({ label = 'Save changes', onClick, disabled }: { label?: string; onClick?: () => void; disabled?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="rounded-lg bg-primary hover:bg-primary text-white text-sm font-medium px-4 py-2 transition disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {label}
    </button>
  );
}

function Toggle({ enabled, onChange }: { enabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={enabled}
      onClick={() => onChange(!enabled)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors duration-200
        ${enabled ? 'bg-primary' : 'bg-surface-container-highest'}`}
    >
      <span
        className={`inline-block h-4 w-4 mt-0.5 rounded-full bg-surface shadow ring-0 transition-transform duration-200
          ${enabled ? 'translate-x-4' : 'translate-x-0.5'}`}
      />
    </button>
  );
}

/* ── tab panels ───────────────────────────────────────────────────────────── */
function ProfileTab() {
  const { data: profile, isLoading } = useProfile();
  const update = useUpdateProfile();

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');

  useEffect(() => {
    if (profile) {
      const full = `${profile.firstName ?? ''} ${profile.lastName ?? ''}`.trim();
      setName(full);
      setPhone(profile.phone ?? '');
    }
  }, [profile]);

  const email = profile?.email ?? '';

  const handleSave = () => {
    const parts = name.trim().split(' ');
    const firstName = parts[0] ?? '';
    const lastName = parts.slice(1).join(' ');
    update.mutate({ firstName, lastName, phone });
  };

  if (isLoading) {
    return (
      <div className="space-y-6">
        <SectionCard title="Personal information" description="Update your name and contact details.">
          <div className="flex items-center gap-2 text-sm text-on-surface-variant">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading profile…
          </div>
        </SectionCard>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SectionCard title="Personal information" description="Update your name and contact details.">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Full name">
            <Input value={name} onChange={e => setName(e.target.value)} placeholder="Jane Smith" />
          </Field>
          <Field label="Email address">
            <Input value={email} disabled className="opacity-60 cursor-not-allowed" />
          </Field>
          <Field label="Phone number">
            <Input value={phone} onChange={e => setPhone(e.target.value)} placeholder="+1 555 000 0000" />
          </Field>
          <Field label="Job title">
            <Input value={profile?.profile?.jobTitle ?? ''} disabled className="opacity-60 cursor-not-allowed" placeholder="Account Executive" />
          </Field>
        </div>
        <SaveButton onClick={handleSave} disabled={update.isPending} />
      </SectionCard>

      <SectionCard title="Profile photo" description="Upload a photo or choose an avatar.">
        <div className="flex items-center gap-4">
          <div className="h-16 w-16 rounded-full bg-gradient-to-br from-primary to-tertiary flex items-center justify-center text-white text-xl font-bold">
            {name?.[0]?.toUpperCase() ?? 'U'}
          </div>
          <div className="space-y-1">
            <button
              onClick={() => notify.success('Avatar upload is not available yet.')}
              className="text-sm font-medium text-primary hover:text-primary"
            >
              Upload photo
            </button>
            <p className="text-xs text-on-surface-variant">JPG, PNG or GIF · max 2 MB</p>
          </div>
        </div>
      </SectionCard>

      <SectionCard title="Password" description="Change your account password.">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-lg">
          <Field label="Current password">
            <Input type="password" placeholder="••••••••" disabled className="opacity-60 cursor-not-allowed" />
          </Field>
          <div />
          <Field label="New password">
            <Input type="password" placeholder="••••••••" disabled className="opacity-60 cursor-not-allowed" />
          </Field>
          <Field label="Confirm new password">
            <Input type="password" placeholder="••••••••" disabled className="opacity-60 cursor-not-allowed" />
          </Field>
        </div>
        <button
          onClick={() => notify.success('Password change is managed via your identity provider.')}
          className="rounded-lg bg-primary hover:bg-primary text-white text-sm font-medium px-4 py-2 transition"
        >
          Update password
        </button>
      </SectionCard>
    </div>
  );
}

function TeamTab() {
  const { data: usersData, isLoading } = useUsers({ limit: 100 });
  const { data: rolesData } = useRoles();
  const users = usersData?.data ?? [];
  const roles = rolesData?.data ?? [];
  // The invite controls are only rendered for a seat the service will accept an
  // invitation from: POST /invitations requires users:invite, which is held by
  // ADMIN (users:*) and SUPER_ADMIN (*) only. Showing the button to everyone
  // turned "the button does nothing" into a 403 toast for the other five roles.
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canInvite = hasPermission('users:invite');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRoleId, setInviteRoleId] = useState('');
  const sendInvitation = useSendInvitation();

  const handleInvite = () => {
    const email = inviteEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      notify.error('Enter a valid email address');
      return;
    }
    sendInvitation.mutate(
      { email, ...(inviteRoleId ? { roleIds: [inviteRoleId] } : {}) },
      {
        onSuccess: () => {
          notify.success(`Invitation queued for ${email}`);
          setInviteEmail('');
          setInviteRoleId('');
        },
        onError: (err) => notify.error(err.message || 'Could not send the invitation'),
      }
    );
  };

  return (
    <div className="space-y-6">
      <SectionCard title="Team members" description="Manage who has access to your workspace.">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-outline-variant">
                <th className="text-start font-medium text-on-surface-variant py-2 pe-4">Member</th>
                <th className="text-start font-medium text-on-surface-variant py-2 pe-4">Role</th>
                <th className="text-start font-medium text-on-surface-variant py-2 pe-4">Status</th>
                <th className="text-start font-medium text-on-surface-variant py-2" />
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr><td colSpan={4} className="py-4 text-sm text-on-surface-variant">Loading team members…</td></tr>
              ) : users.length === 0 ? (
                <tr><td colSpan={4} className="py-4 text-sm text-on-surface-variant">No team members found.</td></tr>
              ) : (
                users.map((u) => (
                  <tr key={u.id} className="border-b border-outline-variant last:border-0">
                    <td className="py-3 pe-4">
                      <div className="flex items-center gap-3">
                        <div className="h-8 w-8 rounded-full bg-gradient-to-br from-primary to-primary
 flex items-center justify-center text-white text-xs font-semibold shrink-0">
                          {(u.firstName?.[0] ?? u.email[0]).toUpperCase()}
                        </div>
                        <div>
                          <p className="font-medium text-on-surface">{u.firstName} {u.lastName}</p>
                          <p className="text-xs text-on-surface-variant">{u.email}</p>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 pe-4">
                      <select className="text-sm border border-outline-variant rounded-lg px-2 py-1 text-on-surface">
                        {roles.map((r) => <option key={r.id} selected={u.roles?.some((ur) => ur.id === r.id)}>{r.name}</option>)}
                      </select>
                    </td>
                    <td className="py-3 pe-4">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium
                        ${u.isActive ? 'bg-success-container text-success' : 'bg-warning-container text-warning'}`}>
                        {u.isActive ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="py-3">
                      <button className="text-xs text-error hover:text-error font-medium">Remove</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {canInvite ? (
          <div className="pt-2 flex flex-wrap items-center gap-3">
            <Input
              type="email"
              placeholder="colleague@company.com"
              className="max-w-xs"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleInvite(); }}
              disabled={sendInvitation.isPending}
            />
            <select
              aria-label="Role for the invited member"
              className="text-sm border border-outline-variant rounded-lg px-2 py-2 text-on-surface"
              value={inviteRoleId}
              onChange={(e) => setInviteRoleId(e.target.value)}
              disabled={sendInvitation.isPending}
            >
              <option value="">No role yet</option>
              {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
            <button
              type="button"
              onClick={handleInvite}
              disabled={sendInvitation.isPending || inviteEmail.trim().length === 0}
              className="rounded-lg bg-primary hover:bg-primary text-white text-sm font-medium px-4 py-2 transition whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {sendInvitation.isPending ? 'Sending…' : 'Invite member'}
            </button>
          </div>
        ) : null}
      </SectionCard>

      <SectionCard title="Roles & permissions" description="Roles determine what each member can access. Create roles and edit granular permissions on the Roles page.">
        {roles.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No roles defined yet.</p>
        ) : (
          <ul className="divide-y divide-outline-variant rounded-lg border border-outline-variant">
            {roles.map((r) => (
              <li key={r.id} className="flex items-center justify-between px-3 py-2.5">
                <span className="text-sm font-medium text-on-surface">{r.name}</span>
                {r.isSystem ? (
                  <span className="rounded-full bg-surface-container-high px-2 py-0.5 text-xs text-on-surface-variant">System</span>
                ) : (
                  <span className="rounded-full bg-primary-container px-2 py-0.5 text-xs text-primary">Custom</span>
                )}
              </li>
            ))}
          </ul>
        )}
        <Link
          href="/settings/roles"
          className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:text-primary"
        >
          Manage roles &amp; permissions
          <ArrowUpRight className="h-4 w-4" />
        </Link>
      </SectionCard>
    </div>
  );
}

function NotificationsTab() {
  const { data: prefs, isLoading } = useNotificationSettings();
  const update = useUpdateNotificationSettings();

  const [localPrefs, setLocalPrefs] = useState({
    dealWon: true, dealLost: false, taskDue: true, newLead: true,
    emailOpen: false, callMissed: true, weeklyDigest: true, systemAlerts: true,
  });

  useEffect(() => {
    if (prefs) {
      setLocalPrefs(prev => ({ ...prev, ...prefs }));
    }
  }, [prefs]);

  const toggle = (k: keyof typeof localPrefs) => {
    const next = { ...localPrefs, [k]: !localPrefs[k] };
    setLocalPrefs(next);
    update.mutate(next);
  };

  const groups = [
    {
      title: 'Deal activity',
      items: [
        { key: 'dealWon' as const,  label: 'Deal won',     desc: 'When a deal moves to Closed Won' },
        { key: 'dealLost' as const, label: 'Deal lost',    desc: 'When a deal moves to Closed Lost' },
        { key: 'newLead' as const,  label: 'New lead',     desc: 'When a new lead is assigned to you' },
      ],
    },
    {
      title: 'Tasks & reminders',
      items: [
        { key: 'taskDue' as const,    label: 'Task due',       desc: 'Remind me 1 hour before a task is due' },
        { key: 'callMissed' as const, label: 'Missed call',    desc: 'When an inbound call is not answered' },
        { key: 'emailOpen' as const,  label: 'Email opened',   desc: 'When a prospect opens your email' },
      ],
    },
    {
      title: 'Digest & system',
      items: [
        { key: 'weeklyDigest' as const,  label: 'Weekly digest',  desc: 'Summary of your activity every Monday' },
        { key: 'systemAlerts' as const,  label: 'System alerts',  desc: 'Downtime, maintenance, security events' },
      ],
    },
  ];

  if (isLoading) {
    return (
      <div className="space-y-6">
        <SectionCard title="Deal activity">
          <div className="flex items-center gap-2 text-sm text-on-surface-variant">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading preferences…
          </div>
        </SectionCard>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {groups.map(g => (
        <SectionCard key={g.title} title={g.title}>
          <div className="space-y-3">
            {g.items.map(item => (
              <div key={item.key} className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-on-surface">{item.label}</p>
                  <p className="text-xs text-on-surface-variant">{item.desc}</p>
                </div>
                <Toggle enabled={Boolean(localPrefs[item.key])} onChange={() => toggle(item.key)} />
              </div>
            ))}
          </div>
        </SectionCard>
      ))}
    </div>
  );
}

function SecurityTab() {
  const { data: mfaStatus, isLoading: mfaLoading } = useMfaStatus();
  const setupMfa = useSetupMfa();
  const enableMfa = useEnableMfa();
  const disableMfa = useDisableMfa();

  const [mfaDialogOpen, setMfaDialogOpen] = useState(false);
  const [mfaDisableDialogOpen, setMfaDisableDialogOpen] = useState(false);
  const [mfaQrUrl, setMfaQrUrl] = useState('');
  const [mfaCode, setMfaCode] = useState('');

  const handleEnable = async () => {
    try {
      const setup = await setupMfa.mutateAsync();
      setMfaQrUrl(setup.qrCodeUrl ?? '');
      setMfaCode('');
      setMfaDialogOpen(true);
    } catch {
      // errors already toasted by mutation hooks
    }
  };

  const confirmEnable = async () => {
    if (!mfaCode) return;
    try {
      await enableMfa.mutateAsync({ code: mfaCode });
      setMfaDialogOpen(false);
      setMfaCode('');
    } catch {
      // errors already toasted by mutation hooks
    }
  };

  const handleDisable = () => {
    setMfaCode('');
    setMfaDisableDialogOpen(true);
  };

  const confirmDisable = async () => {
    if (!mfaCode) return;
    try {
      await disableMfa.mutateAsync({ code: mfaCode });
      setMfaDisableDialogOpen(false);
      setMfaCode('');
    } catch {
      // errors already toasted by mutation hooks
    }
  };

  const mfaEnabled = mfaStatus?.enabled ?? false;

  return (
    <div className="space-y-6">
      <SectionCard title="Two-factor authentication" description="Add an extra layer of security to your account.">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm font-medium text-on-surface">Authenticator app</p>
            <p className="text-xs text-on-surface-variant mt-0.5">
              {mfaLoading
                ? 'Loading MFA status…'
                : mfaEnabled
                  ? 'MFA is currently enabled'
                  : 'Use Google Authenticator or Authy'}
            </p>
          </div>
          <button
            onClick={mfaEnabled ? handleDisable : () => void handleEnable()}
            disabled={mfaLoading || setupMfa.isPending || enableMfa.isPending || disableMfa.isPending}
            className="rounded-lg border border-outline-variant hover:border-primary text-sm font-medium px-4 py-2 text-on-surface transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {mfaLoading ? 'Loading…' : mfaEnabled ? 'Disable' : 'Enable'}
          </button>
        </div>
      </SectionCard>

      {/* MFA Enable Dialog */}
      <Dialog open={mfaDialogOpen} onOpenChange={setMfaDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Set up two-factor authentication</DialogTitle>
            <DialogDescription>
              Scan the QR code with Google Authenticator or Authy, then enter the 6-digit code.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 py-2">
            {mfaQrUrl && (
              <div className="flex justify-center">
                {/* eslint-disable-next-line @next/next/no-img-element -- runtime data-URL QR code; next/image cannot optimize data: sources */}
                <img src={mfaQrUrl} alt="MFA QR Code" className="h-40 w-40 rounded-lg border border-outline-variant" />
              </div>
            )}
            <Input
              type="text"
              inputMode="numeric"
              placeholder="Enter 6-digit code"
              value={mfaCode}
              onChange={e => setMfaCode(e.target.value)}
              maxLength={6}
              className="text-center text-lg tracking-widest font-mono"
              onKeyDown={e => { if (e.key === 'Enter') void confirmEnable(); }}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMfaDialogOpen(false)}>Cancel</Button>
            <Button onClick={() => void confirmEnable()} disabled={mfaCode.length < 6 || enableMfa.isPending}>Verify & Enable</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* MFA Disable Dialog */}
      <Dialog open={mfaDisableDialogOpen} onOpenChange={setMfaDisableDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disable two-factor authentication</DialogTitle>
            <DialogDescription>
              Enter your current 6-digit MFA code to confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="py-2">
            <Input
              type="text"
              inputMode="numeric"
              placeholder="Enter 6-digit code"
              value={mfaCode}
              onChange={e => setMfaCode(e.target.value)}
              maxLength={6}
              className="text-center text-lg tracking-widest font-mono"
              onKeyDown={e => { if (e.key === 'Enter') void confirmDisable(); }}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMfaDisableDialogOpen(false)}>Cancel</Button>
            <Button variant="destructive" onClick={() => void confirmDisable()} disabled={mfaCode.length < 6 || disableMfa.isPending}>Disable MFA</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function useConnectionStatus(calendar: boolean) {
  const accessToken = useAuthStore(s => s.accessToken);
  const userId = useAuthStore(s => s.userId);
  const url = '/api/email/connection' + (calendar ? '?calendar=1' : '');
  const headers = { ...(accessToken?{Authorization: `Bearer ${accessToken}`}:{}), 'x-user-id': userId ?? '' };
  const query = useQuery({
    queryKey: ['integration-connection', userId, calendar],
    queryFn: async () => {
      const res = await fetch(url, { headers, cache: 'no-store' });
      if (!res.ok) throw new Error('Unable to check connection');
      const data = await res.json();
      if (typeof data.connected !== 'boolean' || (data.connected && typeof data.provider !== 'string')) {
        throw new Error('Invalid connection information');
      }
      return data as { connected: boolean; provider: string | null };
    },
    enabled: !!userId,
    retry: false,
  });
  const disconnect = async () => {
    try {
      const res = await fetch(url, { headers, method: 'DELETE' });
      if (!res.ok) throw new Error();
    } catch { notify.error('Could not disconnect. Check your connection and try again.'); }
    await query.refetch();
  };
  return { ...query, disconnect };
}

function IntegrationsTab() {
  const email = useConnectionStatus(false);
  const calendar = useConnectionStatus(true);
  const integrations = [
    { name: 'Google Calendar', desc: 'Sync meetings and follow-ups', icon: '📅', status: calendar, provider: 'google', route: 'gcal' },
    { name: 'Gmail', desc: 'Read and reply from your inbox', icon: '✉️', status: email, provider: 'gmail', route: 'gmail' },
    { name: 'Outlook / Microsoft 365', desc: 'Sync email and replies', icon: '📨', status: email, provider: 'outlook', route: 'outlook' },
  ];

  return (
    <div className="space-y-6">
      <SectionCard title="Connected apps" description="Connect NEXUS to the tools your team already uses.">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {integrations.map(int => (
            <div key={int.name} className="flex items-center justify-between p-3 rounded-xl border border-outline-variant hover:border-outline-variant transition">
              <div className="flex items-center gap-3">
                <span className="text-2xl">{int.icon}</span>
                <div>
                  <p className="text-sm font-medium text-on-surface">{int.name}</p>
                  <p className="text-xs text-on-surface-variant">{int.desc}</p>
                </div>
              </div>
              <button
                disabled={int.status.isFetching || (!int.status.isError && !int.status.data)}
                onClick={() => {
                  if (int.status.isError) { void int.status.refetch(); return; }
                  if (int.status.data?.provider === int.provider) { void int.status.disconnect(); return; }
                  if (int.status.data?.connected && !window.confirm('Replace your current connection?')) return;
                  window.location.href = '/api/email/oauth/' + int.route + '/init';
                }}
                className="text-xs font-medium px-3 py-1.5 rounded-lg border border-outline-variant disabled:opacity-60"
              >
                {int.status.isFetching ? 'Checking…' : int.status.isError ? 'Status unavailable · Retry'
                  : !int.status.data ? 'Sign in to check' : int.status.data.provider === int.provider
                    ? 'Disconnect' : int.status.data.connected ? 'Switch' : 'Connect'}
              </button>
            </div>
          ))}
        </div>
      </SectionCard>
    </div>
  );
}

function LocalizationTab() {
  const router = useRouter();
  const { locale } = useI18n();
  const {data: profile, isLoading} = useProfile();
  const update = useUpdateProfile();
  const [changes,setChanges] = useState<Record<string,string>>({});
  if (isLoading) return <p role="status">Loading preferences…</p>;
  if (!profile) return <p role="alert">Could not load your preferences.</p>;
  const layout = profile.profile?.dashboardLayout ?? {};
  const language = resolveLocale(changes.locale ?? profile.locale ?? locale);
  const timezone = changes.timezone ?? profile.timezone ?? 'UTC';
  const dateFormat = changes.dateFormat ?? String(layout.dateFormat ?? 'DD/MM/YYYY');
  const currency = changes.currency ?? String(layout.currency ?? 'USD');
  const zones = [...new Set(['UTC','Africa/Cairo',timezone, ...Intl.supportedValuesOf('timeZone')])];
  const input = 'w-full rounded-lg border border-outline-variant px-3 py-2 text-sm text-on-surface';
  function save() {
    update.mutate({ locale:language, timezone, dashboardLayout:{ ...layout, dateFormat, currency } }, {
      onSuccess: () => {
        document.cookie = `${LOCALE_COOKIE}=${language};path=/;max-age=31536000;samesite=lax`;
        document.documentElement.lang = language;
        document.documentElement.dir = directionFor(language);
        router.refresh();
      },
    });
  }
  return (
    <SectionCard title="Language & region" description="Arabic uses right-to-left layout. Currency is a default for new deals when no account or pipeline currency applies.">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-lg">
        <Field label="Language">
          <select aria-label="Language" className={input} value={language} onChange={e => setChanges({...changes,locale:e.target.value})}>
            <option value="en">English</option><option value="ar">العربية (Arabic)</option>
          </select>
        </Field>
        <Field label="Timezone">
          <select aria-label="Timezone" className={input} value={timezone} onChange={e => setChanges({...changes,timezone:e.target.value})}>
            {zones.map(zone => <option key={zone}>{zone}</option>)}
          </select>
        </Field>
        <Field label="Date format">
          <select aria-label="Date format" className={input} value={dateFormat} onChange={e => setChanges({...changes,dateFormat:e.target.value})}>
            <option>DD/MM/YYYY</option><option>MM/DD/YYYY</option><option>YYYY-MM-DD</option>
          </select>
        </Field>
        <Field label="Currency">
          <select aria-label="Currency" className={input} value={currency} onChange={e => setChanges({...changes,currency:e.target.value})}>
            {withSaved(currencies,currency).map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </Field>
      </div>
      <SaveButton onClick={save} disabled={update.isPending} />
    </SectionCard>
  );
}

function ApiKeysTab() {
  // One screen owns API tokens: /settings/api-keys. This tab used to carry a
  // second, independent copy of the same table against a different backend, so
  // the two drifted. It now points at the real console.
  return (
    <div className="space-y-6">
      <SectionCard title="API keys" description="Keys that authenticate requests to the NEXUS public API.">
        <div className="flex items-center justify-between gap-4 rounded-xl border border-outline-variant bg-surface-container-low p-4">
          <p className="text-sm text-on-surface-variant">
            Create, scope, rotate and revoke API keys, and see when each one was last used,
            in the API keys console.
          </p>
          <Link
            href="/settings/api-keys"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white transition hover:bg-primary"
          >
            Manage API keys
            <ArrowUpRight className="h-4 w-4" />
          </Link>
        </div>
      </SectionCard>
    </div>
  );
}

const TAB_COMPONENTS: Record<Tab, React.FC> = {
  profile: ProfileTab,
  team: TeamTab,
  notifications: NotificationsTab,
  security: SecurityTab,
  integrations: IntegrationsTab,
  localization: LocalizationTab,
  api: ApiKeysTab,
};

export default function SettingsPage() {
  const [activeTab, setActiveTab] = useState<Tab>('profile');
  const ActiveComponent = TAB_COMPONENTS[activeTab];
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <h1 className="mb-4 text-2xl font-semibold text-on-surface">Settings</h1>
      <div className="mb-6 flex flex-wrap gap-2 border-b border-outline-variant pb-2">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as Tab)}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition ${
              activeTab === tab.id
                ? 'bg-inverse-surface text-white'
                : 'text-on-surface-variant hover:bg-surface-container-high'
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>
      <ActiveComponent />
    </div>
  );
}
