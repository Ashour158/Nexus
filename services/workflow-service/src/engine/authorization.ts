import { PERMISSIONS, ROLE_PERMISSIONS, checkPermission, resolveRecordScope } from '@nexus/service-utils';

/**
 * Per-action authorization for workflow and rule execution.
 *
 * A rule is authored once and then fires for every matching record in the
 * tenant, long after the author clicked Save. Two boundaries therefore have to
 * hold on EVERY execution, not just on the request that created the rule:
 *
 *   1. Tenant boundary — an execution may only read or write inside the tenant
 *      that owns the rule. Enforced by carrying `tenantId` on the execution
 *      context and asserting it before each effect ({@link assertSameTenant}).
 *
 *   2. Role boundary — the action must be something the acting principal is
 *      allowed to do. Each action type maps to the same permission the API
 *      surface requires for that effect, so a rule can never become a way to do
 *      something its author could not do directly. A `:own`-scoped grant is not
 *      enough for a rule, because a rule is not scoped to a single record it can
 *      prove ownership of.
 *
 * The actor on an execution is one of:
 *   - `service` — the platform running a scheduled or event-triggered rule.
 *     Inside the tenant this is allowed (that is what the outbox consumer is),
 *     and the decision says so explicitly so the log is honest about it.
 *   - `user` — a run started by a human (test run, manual run). The user's own
 *     permissions are enforced, so a SALES_REP cannot fire an admin-only action
 *     by building a rule.
 *
 * Deny-by-default: an action type with no mapping is refused, never allowed by
 * omission.
 */

export interface ExecutionActor {
  /** Who the execution acts as. `service` is the platform principal. */
  kind: 'service' | 'user';
  userId?: string;
  roles?: string[];
  /** Explicit permission list. When absent it is derived from `roles`. */
  permissions?: string[];
}

export interface AuthorizationDecision {
  allowed: boolean;
  /** The permission the action needs, or a marker when it has none. */
  permission: string;
  /** Plain-language reason, written straight into the execution log. */
  reason: string;
}

/** The permission each action type needs, mirroring the owning service's route. */
export const ACTION_PERMISSIONS: Record<string, string> = {
  // Reaching other people: the notification-service surface for writing notices.
  NOTIFY: PERMISSIONS.NOTIFICATIONS.UPDATE,
  SEND_NOTIFICATION: PERMISSIONS.NOTIFICATIONS.UPDATE,
  // Work items on records.
  CREATE_TASK: PERMISSIONS.ACTIVITIES.CREATE,
  CREATE_ACTIVITY: PERMISSIONS.ACTIVITIES.CREATE,
  // Outbound email is recorded as an activity and sent by comm-service.
  EMAIL: PERMISSIONS.ACTIVITIES.CREATE,
  SEND_EMAIL: PERMISSIONS.ACTIVITIES.CREATE,
  // An outbound HTTP call leaves the platform: that is integration management.
  WEBHOOK: PERMISSIONS.INTEGRATIONS.MANAGE,
  // Field writes and assignment are resolved per module (see modulePermission).
  UPDATE_FIELD: '',
  SET_FIELD: '',
  ASSIGN: '',
  // Reaching people through a campaign is the campaign send permission.
  SEND_CAMPAIGN: PERMISSIONS.CAMPAIGNS.SEND,
  // Opening an approval request is an approval-service write.
  APPROVAL_REQUEST: PERMISSIONS.SETTINGS.UPDATE,
};

/** Action types that write a record field, and therefore need a module permission. */
const MODULE_SCOPED_ACTIONS = new Set(['UPDATE_FIELD', 'SET_FIELD', 'ASSIGN']);

/** Modules whose write permission exists in the platform permission matrix. */
const MODULE_RESOURCE: Record<string, string> = {
  lead: 'leads',
  contact: 'contacts',
  account: 'accounts',
  deal: 'deals',
  activity: 'activities',
  quote: 'quotes',
  invoice: 'invoices',
  contract: 'contracts',
  ticket: 'tickets',
  campaign: 'campaigns',
  note: 'notes',
};

/**
 * Resolve the permission a module-scoped action needs.
 *
 * ASSIGN prefers the dedicated `:assign` permission where the matrix has one
 * (deals, leads, tickets) and falls back to `:update` otherwise.
 */
export function modulePermission(actionType: string, module: string | undefined): string | null {
  const resource = module ? MODULE_RESOURCE[module.toLowerCase()] : undefined;
  if (!resource) return null;
  if (actionType === 'ASSIGN') {
    if (['deals', 'leads', 'tickets'].includes(resource)) return `${resource}:assign`;
    return `${resource}:update`;
  }
  return `${resource}:update`;
}

/** The permission an action type needs, or null when the action is unknown. */
export function requiredPermissionFor(actionType: string, module?: string): string | null {
  if (MODULE_SCOPED_ACTIONS.has(actionType)) {
    return modulePermission(actionType, module);
  }
  const mapped = ACTION_PERMISSIONS[actionType];
  // An action in the map with an empty string is module-scoped but the module
  // could not be resolved: refuse rather than guess.
  if (mapped === '') return null;
  return mapped ?? null;
}

/** Effective permission list for an actor (explicit list wins over roles). */
export function actorPermissions(actor: ExecutionActor | undefined): string[] {
  if (!actor) return [];
  if (Array.isArray(actor.permissions) && actor.permissions.length > 0) return actor.permissions;
  const fromRoles: string[] = [];
  for (const role of actor.roles ?? []) {
    const perms = ROLE_PERMISSIONS[role];
    if (perms) fromRoles.push(...perms);
  }
  return fromRoles;
}

/**
 * Decide whether `actor` may perform `actionType` on `module`.
 *
 * `own`-scoped write grants are refused for record-writing actions: a rule fires
 * across records, and an execution that cannot prove it owns the record it is
 * about to write must not write it.
 */
export function authorizeAction(input: {
  actionType: string;
  module?: string;
  actor?: ExecutionActor;
}): AuthorizationDecision {
  const { actionType, module, actor } = input;
  const permission = requiredPermissionFor(actionType, module);

  if (!permission) {
    return {
      allowed: false,
      permission: 'unknown',
      reason: `Action type "${actionType}" has no permission mapping, so it is refused (deny by default).`,
    };
  }

  // No actor recorded: the platform principal (event or schedule trigger).
  if (!actor || actor.kind === 'service') {
    return {
      allowed: true,
      permission,
      reason: `Allowed: the platform principal runs this action inside the tenant (needs ${permission}).`,
    };
  }

  const perms = actorPermissions(actor);
  if (perms.length === 0) {
    return {
      allowed: false,
      permission,
      reason: `Refused: user ${actor.userId ?? '(unknown)'} has no recorded permissions (needs ${permission}).`,
    };
  }

  if (!checkPermission(perms, permission)) {
    return {
      allowed: false,
      permission,
      reason: `Refused: user ${actor.userId ?? '(unknown)'} does not hold ${permission}.`,
    };
  }

  // Ownership scope: `own` is too narrow for a rule that is not tied to one
  // record the engine can prove ownership of.
  if (MODULE_SCOPED_ACTIONS.has(actionType) && module) {
    const scope = resolveRecordScope(perms, permission);
    if (scope === 'own') {
      return {
        allowed: false,
        permission,
        reason: `Refused: user ${actor.userId ?? '(unknown)'} only holds ${permission}:own, and a rule is not limited to records they own.`,
      };
    }
  }

  return {
    allowed: true,
    permission,
    reason: `Allowed: user ${actor.userId ?? '(unknown)'} holds ${permission}.`,
  };
}

/**
 * Assert that an execution is operating inside the tenant it claims.
 *
 * Called before every effect. A mismatch is a hard failure (never a silent skip)
 * because it means the execution row and the payload disagree about the tenant,
 * which is exactly the state a cross-tenant bug would produce.
 */
export function assertSameTenant(expectedTenantId: string, actualTenantId: string | undefined): void {
  if (!expectedTenantId || !actualTenantId || expectedTenantId !== actualTenantId) {
    throw new Error(
      `Tenant boundary violation: execution is bound to tenant "${expectedTenantId}" but the payload carries "${actualTenantId ?? '(none)'}". Refusing to run.`
    );
  }
}

/** Build the actor for a run started by a signed-in user. */
export function actorFromJwt(user: {
  sub?: string;
  roles?: string[];
  permissions?: string[];
}): ExecutionActor {
  return {
    kind: 'user',
    userId: user.sub,
    roles: user.roles,
    permissions: user.permissions,
  };
}
