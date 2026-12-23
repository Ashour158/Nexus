import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/**
 * Field-level security, in crm-service's shape.
 *
 * One row is one (module, field, roleName) grant of canRead / canEdit. The rules
 * that make this screen honest live here as types, not as comments in a service:
 *
 *  - Absence of a row is DEFAULT-ALLOW. A tenant with no rows is unaffected, and
 *    a field with no rows for any of a user's roles is readable.
 *  - A field is blocked only when matching rows exist AND every one of them says
 *    canRead false (most-permissive-role-wins).
 *  - Masked fields are omitted from the payload, not nulled, so a caller can tell
 *    "not permitted" from "empty" by the key being absent.
 *
 * The screen used to read metadata-service's FieldPermission (objectType /
 * fieldName / allowedRoles), which no read path consulted. This hook talks to
 * crm-service's table through `/api/crm/field-permissions`, the same table
 * `maskFieldPermissions` enforces.
 */
export interface FieldPermission {
  id: string;
  tenantId: string;
  module: string;
  field: string;
  roleName: string;
  canRead: boolean;
  canEdit: boolean;
  createdAt: string;
}

export interface UpsertFieldPermissionInput {
  module: string;
  field: string;
  roleName: string;
  canRead?: boolean;
  canEdit?: boolean;
}

const KEY = ['field-permissions'] as const;

async function toJson(res: Response) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || 'Request failed');
  return data;
}

/** All field-permission rows for the tenant, optionally narrowed to one module. */
export function useFieldPermissions(module?: string) {
  return useQuery<FieldPermission[]>({
    queryKey: [...KEY, module ?? 'all'],
    queryFn: async () => {
      const qs = module ? `?module=${encodeURIComponent(module)}` : '';
      const data = await fetch(`/api/crm/field-permissions${qs}`).then(toJson);
      const rows = (data as { data?: FieldPermission[] })?.data;
      // FAIL CLOSED: a 200 whose body carries no rows means we did not read the
      // policy. Rendering `[]` would draw an empty grid, and an empty grid on a
      // default-allow model reads as "nothing is restricted" when the truth is
      // "we do not know". Throw so the screen shows an explicit error instead.
      if (!Array.isArray(rows)) {
        throw new Error('Field permission policy response was malformed');
      }
      return rows;
    },
    staleTime: 30_000,
    retry: 1,
  });
}

/** Create or update one grant. Idempotent: crm-service upserts on the natural key. */
export function useUpsertFieldPermission() {
  const qc = useQueryClient();
  return useMutation<FieldPermission, Error, UpsertFieldPermissionInput>({
    mutationFn: (input) =>
      fetch('/api/crm/field-permissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }).then(toJson) as Promise<FieldPermission>,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

/** Soft-delete one grant, returning the field to the default-allow state. */
export function useDeleteFieldPermission() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (id) =>
      fetch(`/api/crm/field-permissions/${id}`, { method: 'DELETE' }).then(toJson),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });
}
