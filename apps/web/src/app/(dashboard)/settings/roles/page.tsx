'use client';

import { useMemo, useState } from 'react';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  useCreateRole, useDeleteRole, useRoleAuthority, useRolePermissionsMatrix,
  useRoles, useUpdateRole, type RoleRef,
} from '@/hooks/use-roles';

// Canonical ordering so common CRUD actions line up left-to-right.
const ACTION_ORDER = ['read', 'create', 'update', 'delete', 'manage', 'export', 'import', 'approve'];

export default function AdminRolesPage() {
  const authority = useRoleAuthority();
  const rolesQuery = useRoles();
  const create = useCreateRole();
  const update = useUpdateRole();
  const removeRole = useDeleteRole();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ id: string; permissions: Set<string> } | null>(null);
  const [msg, setMsg] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const { confirm, ConfirmDialog } = useConfirm();
  const matrixQuery = useRolePermissionsMatrix();

  const roles = rolesQuery.data?.data ?? [];
  const selected = roles.find(role => role.id === selectedId) ?? roles[0];
  const perms = draft && draft.id === selected?.id ? draft.permissions : new Set(selected?.permissions);
  const grantable = new Set(matrixQuery.data?.grantablePermissions);
  const catalog = new Set(matrixQuery.data?.permissions);
  const canEdit = authority.update && !selected?.isSystem && selected?.withinAuthority && !update.isPending;

  const { resources, actions } = useMemo(() => {
    const perms = matrixQuery.data?.permissions ?? [];
    const resSet = new Set<string>();
    const actSet = new Set<string>();
    for (const p of perms) {
      const [res, act] = p.split(':');
      if (!res || res === '*') continue;
      resSet.add(res);
      if (act && act !== '*') actSet.add(act);
    }
    const sortedActions = Array.from(actSet).sort((a, b) => {
      const ia = ACTION_ORDER.indexOf(a);
      const ib = ACTION_ORDER.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    return {
      resources: Array.from(resSet).sort(),
      actions: sortedActions,
    };
  }, [matrixQuery.data]);

  if (!authority.read || rolesQuery.isError || matrixQuery.isError) {
    return <p role="alert">Role permissions unavailable. Check your access and try again.</p>;
  }

  function selectRole(role: RoleRef) {
    setSelectedId(role.id);
    setDraft(null);
    setMsg('');
  }

  function has(perm: string): boolean {
    const resource = perm.split(':')[0];
    return perms.has('*') || perms.has(`${resource}:*`) || perms.has(perm);
  }

  function toggle(perm: string, value: boolean) {
    if (!selected || !canEdit || !grantable.has(perm) || !catalog.has(perm)) return;
    const next = new Set(perms);
    if (value) next.add(perm);
    else next.delete(perm);
    setDraft({ id: selected.id, permissions: next });
  }

  function save() {
    if (!selected || !canEdit) return;
    update.mutate({ id: selected.id, data: { permissions: [...perms] } }, {
      onSuccess: () => { setDraft(null); setMsg('Saved'); },
      onError: error => setMsg(error.message),
    });
  }

  function createRole() {
    if (!authority.create || !newName.trim()) return;
    create.mutate({ name: newName.trim(), description: newDesc.trim() || undefined, permissions: [] }, {
      onSuccess: role => {
        setShowCreate(false);
        setNewName('');
        setNewDesc('');
        selectRole(role);
      },
      onError: error => setMsg(error.message),
    });
  }

  async function remove(r: RoleRef) {
    if (!authority.delete || r.isSystem || !r.withinAuthority) return;
    const ok = await confirm({
      title: 'Delete role',
      description: `Delete role "${r.name}"? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    removeRole.mutate(r.id, {
      onSuccess: () => { setDraft(null); setSelectedId(null); },
      onError: error => setMsg(error.message),
    });
  }

  return (
    <div className="space-y-4">
      {ConfirmDialog}
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Roles &amp; Permissions</h1>
        {authority.create && <button
          onClick={() => setShowCreate(true)}
          className="rounded bg-primary px-3 py-2 text-sm hover:bg-primary"
        >
          Create custom role
        </button>}
      </div>

      {rolesQuery.isLoading || matrixQuery.isLoading ? (
        <div className="text-sm text-on-surface-variant">Loading roles…</div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[220px_1fr]">
          <div className="space-y-1 rounded-xl border border-outline-variant bg-surface p-2">
            {roles.length === 0 && <div className="p-2 text-sm text-on-surface-variant">No roles found.</div>}
            {roles.map((r) => (
              <div
                key={r.id}
                className={`flex items-center justify-between rounded px-3 py-2 text-sm ${
                  r.id === selected?.id ? 'bg-primary/40' : 'hover:bg-surface-container-highest'
                }`}
              >
                <button className="flex-1 text-left" onClick={() => selectRole(r)}>
                  {r.name}
                  {r.isSystem ? <span className="ml-2 text-[10px] text-on-surface-variant">system</span> : null}
                </button>
                {authority.delete && !r.isSystem && r.withinAuthority && (
                  <button
                    onClick={() => remove(r)}
                    className="ml-2 text-on-surface-variant hover:text-error"
                    title="Delete role"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="space-y-3 rounded-xl border border-outline-variant bg-surface p-4">
            {selected ? (
              <>
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-lg font-semibold">{selected.name}</div>
                    <div className="text-sm text-on-surface-variant">
                      {selected.description || 'No description'}
                      {perms.has('*') ? ' · full access (*)' : ''}
                    </div>
                  </div>
                  <button
                    onClick={save}
                    disabled={!canEdit}
                    className="rounded bg-success px-3 py-2 text-sm hover:bg-success disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Save permissions
                  </button>
                </div>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-xs">
                    <thead className="text-left uppercase tracking-wide text-on-surface-variant">
                      <tr>
                        <th className="px-3 py-2">Resource</th>
                        {actions.map((a) => (
                          <th key={a} className="px-3 py-2 text-center">{a}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline-variant">
                      {resources.map((res) => (
                        <tr key={res}>
                          <td className="px-3 py-2 font-medium capitalize">{res}</td>
                          {actions.map((a) => {
                            const perm = `${res}:${a}`;
                            if (!catalog.has(perm)) return <td key={a} />;
                            const scope = a === 'read' && !has(perm)
                              ? ['all','team','own'].find(s => perms.has(perm + ':' + s)) : undefined;
                            return (
                              <td key={a} className="px-3 py-2 text-center">
                                <input
                                  type="checkbox"
                                  aria-label={res + ' ' + a}
                                  checked={has(perm) || Boolean(scope)}
                                  disabled={!canEdit || !grantable.has(perm) || Boolean(scope) || perms.has('*') || perms.has(`${res}:*`)}
                                  onChange={(e) => toggle(perm, e.target.checked)}
                                />
                                {scope && <span className="ms-1 text-xs">{scope}</span>}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {msg ? <div className="text-sm text-on-surface-variant">{msg}</div> : null}
              </>
            ) : (
              <div className="text-sm text-on-surface-variant">Select a role to edit its permissions.</div>
            )}
          </div>
        </div>
      )}

      {showCreate && authority.create && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-on-surface/50 p-4">
          <div className="w-full max-w-lg rounded-xl border border-outline-variant bg-surface p-4">
            <h3 className="text-lg font-semibold">Create custom role</h3>
            <div className="mt-3 grid gap-2">
              <input
                placeholder="Role name (e.g. REGIONAL_MANAGER)"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="rounded border border-outline-variant bg-surface px-3 py-2 text-sm"
              />
              <input
                placeholder="Description"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                className="rounded border border-outline-variant bg-surface px-3 py-2 text-sm"
              />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setShowCreate(false)}
                className="rounded border border-outline-variant px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                disabled={create.isPending}
                onClick={createRole}
                className="rounded bg-primary px-3 py-1.5 text-sm hover:bg-primary"
              >
                Create
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
