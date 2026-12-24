'use client';

import { useMemo, useState } from 'react';
import { Eye, EyeOff, Pencil, PencilOff, ShieldCheck, Trash2, Plus } from 'lucide-react';
import { notify } from '@/lib/toast';
import { useRoles } from '@/hooks/use-roles';
import {
  useFieldPermissions,
  useUpsertFieldPermission,
  useDeleteFieldPermission,
  type FieldPermission,
} from '@/hooks/use-field-permissions';

/**
 * Field-level security, reading the table CRM actually enforces.
 *
 * The rule this screen has to state out loud, because the model behind it is
 * default-allow: a field with no rows is READABLE AND EDITABLE by everyone, and
 * a field is blocked only when every matching role row says no. An empty grid
 * therefore means "nothing is restricted", not "nothing is allowed", and a grid
 * that does not say so is the same lie in a new place as the old screen, which
 * saved rules into a table no read path consulted.
 */

type ModuleKey = 'account' | 'contact' | 'deal' | 'lead';

const MODULES: { key: ModuleKey; label: string }[] = [
  { key: 'account', label: 'Accounts' },
  { key: 'contact', label: 'Contacts' },
  { key: 'deal', label: 'Deals' },
  { key: 'lead', label: 'Leads' },
];

export default function FieldPermissionsSettingsPage() {
  const [module, setModule] = useState<ModuleKey>('contact');
  const [field, setField] = useState('');
  const [roleName, setRoleName] = useState('');
  const [canRead, setCanRead] = useState(true);
  const [canEdit, setCanEdit] = useState(true);

  const { data: rows = [], isLoading, isError, error, refetch } = useFieldPermissions(module);
  const { data: roleData, isLoading: rolesLoading, isError: rolesError } = useRoles();
  const roles = roleData?.data ?? [];
  const upsert = useUpsertFieldPermission();
  const remove = useDeleteFieldPermission();

  // Group by field so a field's rules read together: that is how an administrator
  // thinks about it, and it makes "no rows for this field" visible.
  const byField = useMemo(() => {
    const map = new Map<string, FieldPermission[]>();
    for (const row of rows) {
      const list = map.get(row.field) ?? [];
      list.push(row);
      map.set(row.field, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [rows]);

  const submit = () => {
    const trimmedField = field.trim();
    if (!trimmedField) {
      notify.error('Enter the field name, as the record stores it');
      return;
    }
    if (!roleName) {
      notify.error('Choose the role this rule applies to');
      return;
    }
    upsert.mutate(
      { module, field: trimmedField, roleName, canRead, canEdit },
      {
        onSuccess: () => {
          notify.success(`${trimmedField} saved for ${roleName}`);
          setField('');
        },
        onError: (err) => notify.error(err.message || 'The rule was not saved'),
      }
    );
  };

  const flip = (row: FieldPermission, patch: { canRead?: boolean; canEdit?: boolean }) => {
    upsert.mutate(
      { module: row.module, field: row.field, roleName: row.roleName, ...patch },
      {
        onError: (err) => notify.error(err.message || 'The rule was not saved'),
      }
    );
  };

  const policyUnavailable = isError;

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
      <header className="space-y-2">
        <h1 className="flex items-center gap-2 text-2xl font-semibold text-on-surface"><ShieldCheck className="h-6 w-6 text-primary" aria-hidden /> Field permissions</h1>
        <p className="max-w-3xl text-sm text-on-surface-variant">
          Which roles can read and edit individual fields on accounts, contacts, deals and leads. These rules are
          enforced when the record is read and when it is saved, so a field a role cannot read is left out of the
          response entirely rather than shown empty.
        </p>
        <p className="max-w-3xl rounded-lg border border-outline-variant bg-surface-container-low p-3 text-sm text-on-surface-variant">
          <strong className="font-semibold text-on-surface">No rule means allowed.</strong> A field with no rule below
          is readable and editable by every role. A field is blocked only when every role a person holds has a rule
          saying no. Administrators and super administrators are never restricted.
        </p>
      </header>

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Module">
        {MODULES.map((m) => (
          <button
            key={m.key}
            type="button"
            role="tab"
            aria-selected={module === m.key}
            onClick={() => setModule(m.key)}
            className={`rounded-lg px-4 py-2 text-sm font-bold transition ${
              module === m.key
                ? 'bg-primary text-on-primary'
                : 'border border-outline-variant bg-surface text-on-surface-variant hover:bg-surface-container-high'
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      <section className="rounded-xl border border-outline-variant bg-surface p-4 shadow-card">
        <h2 className="text-sm font-bold text-on-surface">Add a rule</h2>
        <p className="mt-1 text-xs text-on-surface-variant">
          One rule covers one field for one role. Adding a second rule for the same field and role updates it.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr_auto_auto_auto] sm:items-end">
          <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            <span>Field</span>
            <input
              value={field}
              onChange={(e) => setField(e.target.value)}
              placeholder="e.g. annualRevenue"
              className="h-10 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm normal-case text-on-surface outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
            />
          </label>
          <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            <span>Role</span>
            <select
              value={roleName}
              onChange={(e) => setRoleName(e.target.value)}
              className="h-10 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm normal-case text-on-surface outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
            >
              <option value="">{rolesLoading ? 'Loading roles…' : 'Choose a role'}</option>
              {roles.map((role) => (
                <option key={role.id} value={role.name}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex h-10 items-center gap-2 text-sm text-on-surface">
            <input type="checkbox" checked={canRead} onChange={(e) => setCanRead(e.target.checked)} />
            Can read
          </label>
          <label className="flex h-10 items-center gap-2 text-sm text-on-surface">
            <input type="checkbox" checked={canEdit} onChange={(e) => setCanEdit(e.target.checked)} />
            Can edit
          </label>
          <button
            type="button"
            onClick={submit}
            disabled={upsert.isPending}
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-on-primary disabled:opacity-60"
          >
            <Plus className="h-4 w-4" />
            Save rule
          </button>
        </div>
        {rolesError ? (
          <p className="mt-2 text-xs text-error">
            The role list could not be loaded, so a rule cannot be saved right now. The rules below are still the
            enforced ones.
          </p>
        ) : null}
      </section>

      {policyUnavailable ? (
        <section className="rounded-xl border border-error/40 bg-surface p-6">
          <h2 className="flex items-center gap-2 text-sm font-bold text-on-surface">
            <ShieldCheck className="h-4 w-4 text-error" />
            The field policy could not be read
          </h2>
          <p className="mt-2 text-sm text-on-surface-variant">
            {error instanceof Error ? error.message : 'The policy request failed.'} Nothing here is shown as allowed or
            denied, because an empty grid would read as &ldquo;nothing is restricted&rdquo; when the truth is that the
            policy is unknown.
          </p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="mt-4 inline-flex items-center rounded-lg border border-outline-variant px-4 py-2 text-sm font-bold text-on-surface"
          >
            Try again
          </button>
        </section>
      ) : isLoading ? (
        <section className="rounded-xl border border-outline-variant bg-surface p-6 text-sm text-on-surface-variant">
          Reading the field policy…
        </section>
      ) : byField.length === 0 ? (
        <section className="rounded-xl border border-outline-variant bg-surface p-8 text-center">
          <ShieldCheck className="mx-auto h-8 w-8 text-outline" />
          <h2 className="mt-3 text-sm font-bold text-on-surface">No field rules for this module</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-on-surface-variant">
            Every field on {MODULES.find((m) => m.key === module)?.label.toLowerCase()} is readable and editable by every
            role. Add a rule above to restrict one.
          </p>
        </section>
      ) : (
        <section className="space-y-3">
          {byField.map(([fieldName, fieldRows]) => (
            <article key={fieldName} className="overflow-hidden rounded-xl border border-outline-variant bg-surface">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-outline-variant bg-surface-container-low px-4 py-2">
                <p className="text-sm font-bold text-on-surface">{fieldName}</p>
                <p className="text-xs text-on-surface-variant">
                  {fieldRows.length} {fieldRows.length === 1 ? 'role rule' : 'role rules'}
                </p>
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-start text-xs uppercase text-on-surface-variant">
                    <th className="px-4 py-2 text-start font-semibold">Role</th>
                    <th className="px-4 py-2 text-start font-semibold">Read</th>
                    <th className="px-4 py-2 text-start font-semibold">Edit</th>
                    <th className="px-4 py-2 text-end font-semibold">Rule</th>
                  </tr>
                </thead>
                <tbody>
                  {fieldRows.map((row) => (
                    <tr key={row.id} className="border-t border-outline-variant">
                      <td className="px-4 py-2 text-on-surface">{row.roleName}</td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => flip(row, { canRead: !row.canRead })}
                          aria-pressed={row.canRead}
                          className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold ${
                            row.canRead
                              ? 'bg-success-container text-on-success-container'
                              : 'bg-error-container text-on-error-container'
                          }`}
                        >
                          {row.canRead ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                          {row.canRead ? 'Can read' : 'Cannot read'}
                        </button>
                      </td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => flip(row, { canEdit: !row.canEdit })}
                          aria-pressed={row.canEdit}
                          className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold ${
                            row.canEdit
                              ? 'bg-success-container text-on-success-container'
                              : 'bg-error-container text-on-error-container'
                          }`}
                        >
                          {row.canEdit ? <Pencil className="h-3.5 w-3.5" /> : <PencilOff className="h-3.5 w-3.5" />}
                          {row.canEdit ? 'Can edit' : 'Cannot edit'}
                        </button>
                      </td>
                      <td className="px-4 py-2 text-end">
                        <button
                          type="button"
                          onClick={() =>
                            window.confirm(`Remove the rule for ${fieldName}? This restores default access for ${row.roleName}.`) && remove.mutate(row.id, {
                              onSuccess: () => notify.success(`${fieldName} is open to ${row.roleName} again`),
                              onError: (err) => notify.error(err.message || 'The rule was not removed'),
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant px-2 py-1 text-xs font-semibold text-on-surface-variant hover:bg-surface-container-high"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </article>
          ))}
          <p className="text-xs text-on-surface-variant">
            Removing a rule returns that field to the default: readable and editable by that role.
          </p>
        </section>
      )}
    </div>
  );
}
