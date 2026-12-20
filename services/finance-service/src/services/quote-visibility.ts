import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, PERMISSIONS } from '@nexus/service-utils';

const privateField = /^(?:margin.*|lineMargins|unitCost|costPrice|costTotal|totalCost|grossProfit)$/i;

// Revision snapshots may contain nested pricing details. Diff rows represent
// sensitive fields as {field, from, to} instead of a normal object property.
function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter(item => !(item && typeof item.field === 'string' && privateField.test(item.field))).map(redact);
  }
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !privateField.test(key))
    .map(([key, child]) => [key, redact(child)]));
}

export function visibleQuoteData(user: Pick<JwtPayload, 'permissions' | 'roles'>, value: unknown): unknown {
  if (checkPermission(user.permissions ?? [], PERMISSIONS.QUOTES.APPROVE) ||
      user.roles?.some(role => ['ADMIN', 'SUPER_ADMIN'].includes(role.toUpperCase()))) return value;
  return redact(value);
}
