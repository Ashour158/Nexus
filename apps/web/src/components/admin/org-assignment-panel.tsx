'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth.store';
import { useUsers } from '@/hooks/use-users';
import {
  useDepartments,
  useLevels,
  useAssignUserOrg,
  useUserAssignment,
  type Department,
  type UserOrgAssignment,
} from '@/hooks/use-org';

const inputClass =
  'mt-1 w-full rounded border border-outline-variant bg-inverse-surface px-2 py-2 text-sm text-inverse-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60';

/**
 * Org assignment (manager / department / level / job title) for a single user.
 * PATCHes `/users/:id/org` on auth-service. Styled for the dark admin shell.
 *
 * `initial` seeds the current assignment when the caller already has it; the
 * fields are otherwise editable from empty. Gated on `users:update`.
 */
export function OrgAssignmentPanel({
  userId,
  initial: supplied,
}: {
  userId: string;
  initial?: UserOrgAssignment;
}) {
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canEdit = hasPermission('users:update');

  const usersQuery = useUsers({ limit: 200 });
  const { data: departments } = useDepartments(false);
  const { data: levels } = useLevels();
  const assignment = useUserAssignment(userId);
  const initial = supplied ?? assignment.data;
  const assign = useAssignUserOrg();

  const [dirty, setDirty] = useState<Partial<Record<keyof UserOrgAssignment,boolean>>>({});
  const [managerId, setManagerId] = useState(initial?.managerId ?? '');
  const [departmentId, setDepartmentId] = useState(initial?.departmentId ?? '');
  const [levelId, setLevelId] = useState(initial?.levelId ?? '');
  const [jobTitle, setJobTitle] = useState(initial?.jobTitle ?? '');
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (initial && !Object.keys(dirty).length) {
      setManagerId(initial.managerId ?? '');
      setDepartmentId(initial.departmentId ?? '');
      setLevelId(initial.levelId ?? '');
      setJobTitle(initial.jobTitle ?? '');
    }
  }, [initial, dirty]);

  if (!initial) return <p>{assignment.isError ? 'Could not load organization details.' : 'Loading organization…'}</p>;

  const users = (usersQuery.data?.data ?? []).filter((u) => u.id !== userId);
  const depts = (departments ?? []) as Department[];
  const lvls = levels ?? [];

  async function save() {
    setBanner(null);
    const payload: UserOrgAssignment = {
      ...(dirty.managerId ? { managerId: managerId || null } : {}),
      ...(dirty.departmentId ? { departmentId: departmentId || null } : {}),
      ...(dirty.levelId ? { levelId: levelId || null } : {}),
      ...(dirty.jobTitle ? { jobTitle: jobTitle.trim() || null } : {}),
    };
    try {
      await assign.mutateAsync({ id: userId, data: payload });
      await assignment.refetch();
      setDirty({});
      setBanner({ kind: 'ok', text: 'Org assignment saved.' });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : 'Save failed.' });
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-outline-variant bg-inverse-surface p-4">
      <h3 className="font-semibold">Organization</h3>
      {banner ? (
        <div
          className={`rounded border px-3 py-2 text-sm ${
            banner.kind === 'ok'
              ? 'border-success bg-success-container/40 text-success'
              : 'border-error bg-error-container/40 text-error'
          }`}
        >
          {banner.text}
        </div>
      ) : null}
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-sm text-outline">
          Manager
          <select
            className={inputClass}
            value={managerId}
            onChange={(e) => { setManagerId(e.target.value); setDirty(d=>({...d,managerId:true})); }}
            disabled={!canEdit}
          >
            <option value="">— None —</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.firstName} {u.lastName} ({u.email})
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm text-outline">
          Department
          <select
            className={inputClass}
            value={departmentId}
            onChange={(e) => { setDepartmentId(e.target.value); setDirty(d=>({...d,departmentId:true})); }}
            disabled={!canEdit}
          >
            <option value="">— Unassigned —</option>
            {depts.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm text-outline">
          Level
          <select
            className={inputClass}
            value={levelId}
            onChange={(e) => { setLevelId(e.target.value); setDirty(d=>({...d,levelId:true})); }}
            disabled={!canEdit}
          >
            <option value="">— Unassigned —</option>
            {lvls.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm text-outline">
          Job title
          <input
            className={inputClass}
            value={jobTitle}
            onChange={(e) => { setJobTitle(e.target.value); setDirty(d=>({...d,jobTitle:true})); }}
            disabled={!canEdit}
            placeholder="e.g. Account Executive"
          />
        </label>
      </div>
      {canEdit ? (
        <div className="flex justify-end">
          <Button onClick={save} isLoading={assign.isPending} className="bg-primary hover:bg-primary">
            Save org assignment
          </Button>
        </div>
      ) : (
        <p className="text-xs text-on-surface-variant">Editing requires the users:update permission.</p>
      )}
    </section>
  );
}
