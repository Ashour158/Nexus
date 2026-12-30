'use client';
import { ServiceWorkspace } from '@/components/layout/service-workspace';

import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';
import { useDepartments, useLevels } from '@/hooks/use-org';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useAssignUserRoles,
  useDeactivateUser,
  useSendInvitation,
  useResetUserPassword,
  useRoles,
  useUpdateUser,
  useUsers,
  type RoleRef,
} from '@/hooks/use-users';
import { formatDateTime } from '@/lib/format';

/**
 * Accessible multi-role assignment control. Users are many-to-many with roles;
 * the backend `PATCH /users/:id/roles` replaces the whole set from `roleIds[]`,
 * so each toggle submits the full selection.
 */
function RoleMultiSelect({
  roles,
  selectedIds,
  onChange,
  disabled,
}: {
  roles: RoleRef[];
  selectedIds: string[];
  onChange: (roleIds: string[]) => void;
  disabled?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const selectedNames = roles.filter((r) => selectedIds.includes(r.id)).map((r) => r.name);
  const label = selectedNames.length ? selectedNames.join(', ') : 'No roles';

  const toggle = (roleId: string, checked: boolean) => {
    const next = checked
      ? [...selectedIds, roleId]
      : selectedIds.filter((id) => id !== roleId);
    onChange(next);
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Assign roles"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className="flex h-8 min-w-[9rem] max-w-[16rem] items-center justify-between gap-2 rounded-md border border-outline-variant bg-surface px-2 text-xs text-on-surface disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className="truncate">{label}</span>
        <span aria-hidden className="text-on-surface-variant">▾</span>
      </button>
      {open ? (
        <div
          role="listbox"
          aria-label="Available roles"
          aria-multiselectable="true"
          className="absolute z-20 mt-1 max-h-56 w-56 overflow-auto rounded-md border border-outline-variant bg-surface p-1 shadow-lg"
        >
          {roles.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-on-surface-variant">No roles available.</p>
          ) : (
            roles.map((r) => {
              const checked = selectedIds.includes(r.id);
              return (
                <label
                  key={r.id}
                  role="option"
                  aria-selected={checked}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs text-on-surface hover:bg-surface-container-high"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => toggle(r.id, e.target.checked)}
                    className="rounded border-outline-variant"
                  />
                  <span className="truncate">{r.name}</span>
                </label>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}

const blankPlacement = {departmentId:'', managerId:'', jobTitle:'', levelId:''};
function PlacementFields({value,change}:{value:typeof blankPlacement;change:(next:typeof blankPlacement)=>void}) {
  const departments=useDepartments(false);
  const levels=useLevels();
  const managers=useUsers({isActive:true, limit:100});
  const fields = [
    ['departmentId','Department',departments.data ?? []],
    ['levelId','Job level',levels.data ?? []],
    ['managerId','Reports to',(managers.data?.data ?? []).map(u=>({id:u.id,name:u.firstName+' '+u.lastName+' · '+u.email}))],
  ] as const;
  return <fieldset className="space-y-3 border-t border-outline-variant pt-3">
    <legend className="font-semibold">Work assignment</legend>
    <label className="block text-sm">Job title
      <Input maxLength={128} value={value.jobTitle} onChange={e=>change({...value,jobTitle:e.target.value})}/>
    </label>
    {fields.map(([key,label,options])=><label className="block text-sm" key={key}>{label}
      <select className="block w-full rounded border border-outline-variant bg-surface p-2" value={value[key]} onChange={e=>change({...value,[key]:e.target.value})}>
        <option value="">Not assigned</option>
        {options.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
      </select>
    </label>)}
    {(departments.isError || levels.isError || managers.isError) && <p role="alert">Some assignment choices could not be loaded.</p>}
    <p className="text-xs">Service department membership does not grant Desk access. Invite agents separately after activation.</p>
  </fieldset>;
}

export default function SettingsUsersPage(): JSX.Element {
  const [search, setSearch] = useState('');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [placement,setPlacement]=useState(blankPlacement);
  const canPlace = useAuthStore(s=>s.hasPermission('users:update'));
  const [inviteFirst, setInviteFirst] = useState('');
  const [inviteLast, setInviteLast] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRoleId, setInviteRoleId] = useState('');
  const [resetResult, setResetResult] = useState<{ email: string; password: string } | null>(null);

  const [leaver, setLeaver] = useState<{ id: string; email: string } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [active,setActive] = useState(true);
  const usersQuery = useUsers({ search, limit: 100, isActive:active });
  const rolesQuery = useRoles();
  const [invitationNotice, setInvitationNotice] = useState('');
  const inviteUser = useSendInvitation();
  const [pendingPage, setPendingPage] = useState(1);
  const [pendingEmail, setPendingEmail] = useState('');
  const cache = useQueryClient();
  const inviteParams = new URLSearchParams({ status: 'PENDING', page: String(pendingPage), limit: '25' });
  if (pendingEmail) inviteParams.set('email', pendingEmail);
  const revoke = useMutation({
    mutationFn: (id: string) => apiClients.auth.delete('/invitations/' + encodeURIComponent(id)),
    onSuccess: () => {
      setInvitationNotice('Invitation revoked. The old link can no longer be used.');
      setPendingPage(1);
      void cache.invalidateQueries({ queryKey: ['invitations'] });
    },
    onError: () => setInvitationNotice('Unable to confirm revocation. Reload the list before trying again.'),
  });
  const pending = useQuery({
    queryKey:['invitations','pending',pendingPage,pendingEmail],
    queryFn:()=>apiClients.auth.get<{invitations:{id:string;email:string;roleIds:string[];expiresAt:string}[];total:number}>('/invitations?'+inviteParams),
  });
  const assignRoles = useAssignUserRoles();
  const updateUser = useUpdateUser();
  const deactivateUser = useDeactivateUser();
  const resetPassword = useResetUserPassword();

  const users = usersQuery.data?.data ?? [];
  useEffect(() => {
    const selected = new URLSearchParams(window.location.hash.slice(1)).get('user');
    if (!selected) return;
    const match = usersQuery.data?.data.find(row => row.id === selected);
    if (match) {
      setSearch(match.email);
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    }
  }, [usersQuery.data]);
  const roles = useMemo(
    () => rolesQuery.data?.data ?? [],
    [rolesQuery.data]
  );
  const defaultRoleId = useMemo(() => roles.find(role => role.name === 'SALES_REP')?.id ?? '', [roles]);

  return (
    <div className="space-y-4 px-6 py-6">
      <dialog ref={dialog} aria-labelledby="deactivate-title" onClose={() => setLeaver(null)}
        className="max-w-md rounded-xl bg-surface p-6 text-on-surface shadow-xl backdrop:bg-black/40">
        <h2 id="deactivate-title" className="font-semibold">Deactivate {leaver?.email}?</h2>
        <p className="my-3 text-sm">Access ends immediately. Open leads, accounts, contacts and deals stay assigned until you transfer them.</p>
        <Link href="/settings/data-privacy" className="text-sm underline">Transfer CRM ownership first</Link>
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => dialog.current?.close()}>Cancel</Button>
          <Button type="button" disabled={!leaver || deactivateUser.isPending} onClick={() => {
            if (!leaver) return;
            deactivateUser.mutate(leaver.id, { onSuccess: () => { dialog.current?.close(); setActive(false); } });
          }}>Deactivate user</Button>
        </div>
      </dialog>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-on-surface">User Management</h1>
          <p className="text-sm text-on-surface-variant">Invite users, manage role and account status.</p>
        </div>
        <Button type="button" onClick={() => setInviteOpen(true)}>
          + Invite User
        </Button>
      </header>
      <ServiceWorkspace manage />

      <section className="rounded-lg border border-outline-variant bg-surface p-4">
        <div className="flex items-center gap-4 pb-3">
          <select aria-label="Account status" value={active?'active':'inactive'} onChange={e=>setActive(e.target.value==='active')}>
            <option value="active">Active users</option>
            <option value="inactive">Suspended users</option>
          </select>
          <a className="underline" href="/settings/data-privacy">Transfer CRM ownership</a>
        </div>
        <div className="max-w-md">
          <Input
            placeholder="Search users by name or email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </section>

      <section className="overflow-x-auto rounded-lg border border-outline-variant bg-surface">
        {usersQuery.isLoading ? (
          <div className="p-4">
            <Skeleton className="h-56 rounded-md" />
          </div>
        ) : (
          <table className="min-w-full text-sm">
            <thead className="bg-surface-container-low text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-3 py-2 text-start">Avatar</th>
                <th className="px-3 py-2 text-start">Name</th>
                <th className="px-3 py-2 text-start">Email</th>
                <th className="px-3 py-2 text-start">Role</th>
                <th className="px-3 py-2 text-start">Status</th>
                <th className="px-3 py-2 text-start">Last login</th>
                <th className="px-3 py-2 text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className="border-t border-outline-variant">
                  <td className="px-3 py-2">
                    <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-inverse-surface text-xs font-semibold text-white">
                      {(u.firstName?.[0] ?? 'U').toUpperCase()}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-medium text-on-surface">
                    <Link className="text-primary underline" href={`/settings/users/${u.id}`}>{[u.firstName, u.lastName].filter(Boolean).join(' ') || u.email}</Link>
                  </td>
                  <td className="px-3 py-2">{u.email}</td>
                  <td className="px-3 py-2">
                    <RoleMultiSelect
                      roles={roles}
                      selectedIds={(u.roles ?? []).map((r) => r.id)}
                      onChange={(roleIds) => assignRoles.mutate({ id: u.id, roleIds })}
                      disabled={assignRoles.isPending}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                        u.isActive ? 'bg-success-container text-on-success-container' : 'bg-surface-container-high text-on-surface'
                      }`}
                    >
                      {u.isActive ? 'active' : u.identitySyncPending ? 'Suspended locally · identity sync pending' : 'inactive'}
                    </span>
                  </td>
                  <td className="px-3 py-2">{u.lastLoginAt ? formatDateTime(u.lastLoginAt) : '—'}</td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          const next = !u.isActive;
                          if (next && !u.identitySyncPending) {
                            updateUser.mutate({ id: u.id, data: { isActive: true } });
                          } else if (u.isActive) {
                            setLeaver({ id: u.id, email: u.email });
                            dialog.current?.showModal();
                          } else {
                            deactivateUser.mutate(u.id, {onSuccess:()=>setActive(false)});
                          }
                        }}
                      >
                        {u.isActive ? 'Deactivate' : u.identitySyncPending ? 'Retry identity sync' : 'Activate'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={resetPassword.isPending}
                        onClick={() => {
                          if (
                            !window.confirm(
                              `Reset password for ${u.email}? A one-time temporary password will be generated and their current password will stop working.`
                            )
                          ) {
                            return;
                          }
                          resetPassword.mutate(u.id, {
                            onSuccess: (res) =>
                              setResetResult({ email: u.email, password: res.temporaryPassword }),
                            onError: (err) =>
                              window.alert(`Could not reset password: ${err.message}`),
                          });
                        }}
                      >
                        Reset password
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {users.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-on-surface-variant">
                    No users found.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        )}
      </section>

      {resetResult ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-inverse-surface/50 p-4">
          <div className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-lg bg-surface p-5 shadow-xl">
            <h2 className="text-lg font-semibold text-on-surface">Temporary password</h2>
            <p className="mt-2 text-sm text-on-surface-variant">
              Share this one-time password with <span className="font-medium">{resetResult.email}</span>. They
              will be required to set a new password on their next sign-in. It won&apos;t be shown again.
            </p>
            <div className="mt-3 flex items-center gap-2 rounded-md bg-surface-container-high p-3">
              <code className="flex-1 select-all break-all font-mono text-sm text-on-surface">
                {resetResult.password}
              </code>
              <Button
                type="button"
                variant="secondary"
                onClick={() => navigator.clipboard?.writeText(resetResult.password)}
              >
                Copy
              </Button>
            </div>
            <div className="mt-4 flex justify-end">
              <Button type="button" onClick={() => setResetResult(null)}>
                Done
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {pending.isError && <p role="alert">Pending invitations could not be loaded.</p>}
      <section className="rounded-lg border p-4">
        <h2 className="font-semibold">Pending invitations {pending.data && '('+pending.data.total+')'}</h2>
        <form className="my-2 flex flex-wrap items-end gap-2" onSubmit={event=>{
          event.preventDefault();
          setPendingEmail(String(new FormData(event.currentTarget).get('email')).trim());
          setPendingPage(1);
        }}>
          <label>Invitation email<Input type="email" name="email" placeholder="Exact email address" /></label>
          <Button type="submit">Find invitation</Button>
          <Button type="reset" variant="secondary" onClick={()=>{setPendingPage(1);setPendingEmail('');}}>Clear</Button>
        </form>
        {pending.isLoading && <p role="status">Loading invitations…</p>}
        {pending.data?.total === 0 && <p>No pending invitations found.</p>}
        {pending.data?.invitations.map(item=><div key={item.id} className="flex flex-wrap items-center justify-between gap-2 border-b py-2">
          <span>{item.email} · Expires {new Date(item.expiresAt).toLocaleDateString()}</span>
          <Button type="button" disabled={inviteUser.isPending || revoke.isPending} onClick={()=>{
            if (!window.confirm('Replace the previous link and queue another invitation for '+item.email+'?')) return;
            inviteUser.mutate({email:item.email, roleIds:item.roleIds},{
              onSuccess:()=>setInvitationNotice('Replacement invitation queued for '+item.email+'. Delivery depends on the mail connection.'),
              onError:()=>setInvitationNotice('Unable to resend invitation. Check access and mail configuration.'),
            });
          }}>Resend invitation</Button>
          <Button variant="secondary" type="button" disabled={revoke.isPending || inviteUser.isPending} onClick={()=>{
            if (window.confirm('Revoke the invitation for '+item.email+'? Their current link will stop working.')) revoke.mutate(item.id);
          }}>Revoke invitation</Button>
        </div>)}
        {(pendingPage > 1 || (pending.data?.total ?? 0) > 25) && <div className="flex items-center gap-3 pt-3">
          <Button type="button" disabled={pendingPage===1} onClick={()=>setPendingPage(pendingPage-1)}>Previous invitations</Button>
          <span>Page {pendingPage}</span>
          <Button type="button" disabled={pendingPage*25 >= (pending.data?.total ?? 0)} onClick={()=>setPendingPage(pendingPage+1)}>Next invitations</Button>
        </div>}
      </section>
      {invitationNotice && <p role="status">{invitationNotice}</p>}
      {inviteOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-inverse-surface/50 p-4">
          <div className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-lg bg-surface p-5 shadow-xl">
            <h2 className="text-lg font-semibold text-on-surface">Invite User</h2>
            {inviteUser.isError && <p role="alert">Invitation failed. Check the email address, existing membership and role.</p>}
            <div className="mt-3 space-y-3">
              <Input placeholder="First name" value={inviteFirst} onChange={(e) => setInviteFirst(e.target.value)} />
              <Input placeholder="Last name" value={inviteLast} onChange={(e) => setInviteLast(e.target.value)} />
              <Input placeholder="Email" type="email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} />
              <select
                aria-label="Role"
                value={inviteRoleId}
                onChange={(e) => setInviteRoleId(e.target.value)}
                className="h-9 w-full rounded-md border border-outline-variant bg-surface px-3 text-sm"
              >
                <option value="">Select role</option>
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              {canPlace && <PlacementFields value={placement} change={setPlacement} />}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => {setPlacement(blankPlacement);setInviteOpen(false);}}>
                Cancel
              </Button>
              <Button
                type="button"
                disabled={!inviteEmail.trim() || !(inviteRoleId || defaultRoleId)}
                isLoading={inviteUser.isPending}
                onClick={async () => {
                  try {
                    await inviteUser.mutateAsync({
                    ...(canPlace && {
                      jobTitle:placement.jobTitle.trim() || undefined,
                      managerId:placement.managerId || undefined,
                      levelId:placement.levelId || undefined,
                      departmentId:placement.departmentId || undefined,
                    }),
                    firstName: inviteFirst.trim() || undefined,
                    lastName: inviteLast.trim() || undefined,
                    email: inviteEmail.trim(),
                    roleIds: [inviteRoleId || defaultRoleId].filter(Boolean),
                    });
                  } catch {
                    return;
                  }
                  setInvitationNotice('Invitation queued for ' + inviteEmail.trim() + '. Delivery depends on your mail connection.');
                  setInviteOpen(false);
                  setPlacement(blankPlacement);
                  setInviteFirst('');
                  setInviteLast('');
                  setInviteEmail('');
                  setInviteRoleId('');
                }}
              >
                Send invite
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
