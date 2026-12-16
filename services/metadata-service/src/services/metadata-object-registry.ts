import { ValidationError } from '@nexus/service-utils';

/**
 * The objects a promotion can move, and how to address one in production.
 *
 * A promotion applies by NATURAL KEY, not by row id: the sandbox and production
 * are different rows, and an id from one is meaningless in the other. Each
 * entry says which Prisma model holds the object, which fields are the natural
 * key, and which fields make up the payload a diff compares.
 */

export type PromotableObjectType =
  | 'customField'
  | 'validationRule'
  | 'pageLayout'
  | 'layoutRule'
  | 'customModule'
  | 'globalSet'
  | 'relatedList';

export interface ObjectAdapter {
  readonly type: PromotableObjectType;
  /** Prisma delegate name on the client, e.g. `customFieldDefinition`. */
  readonly model: string;
  /** Fields that identify the object; uniquely scopes the row within a tenant. */
  readonly keyFields: readonly string[];
  /**
   * Prisma's generated name for the compound unique index (`tenantId` + `keyFields`),
   * when one exists in the schema. Adapters without a compound unique index fall back
   * to natural-key `findFirst` → `update`/`create`.
   */
  readonly compoundKey?: string;
  /** Fields a promotion writes and a diff compares. */
  readonly payloadFields: readonly string[];
}

export const OBJECT_ADAPTERS: Record<PromotableObjectType, ObjectAdapter> = {
  customField: {
    type: 'customField',
    model: 'customFieldDefinition',
    keyFields: ['entityType', 'apiKey'],
    compoundKey: 'tenantId_entityType_apiKey',
    payloadFields: [
      'entityType', 'name', 'apiKey', 'fieldType', 'options', 'config',
      'globalSetId', 'required', 'showOnCard', 'position', 'isActive',
    ],
  },
  validationRule: {
    type: 'validationRule',
    model: 'validationRule',
    keyFields: ['objectType', 'name'],
    compoundKey: 'tenantId_objectType_name',
    payloadFields: ['objectType', 'name', 'condition', 'requirement', 'errorMessage', 'isActive'],
  },
  pageLayout: {
    type: 'pageLayout',
    model: 'pageLayout',
    keyFields: ['module', 'name'],
    compoundKey: 'tenantId_module_name',
    payloadFields: ['module', 'name', 'isDefault', 'assignedProfiles', 'sections', 'isActive'],
  },
  layoutRule: {
    type: 'layoutRule',
    model: 'layoutRule',
    keyFields: ['layoutId', 'name'],
    compoundKey: 'tenantId_layoutId_name',
    payloadFields: ['layoutId', 'name', 'triggerField', 'operator', 'triggerValue', 'actions', 'position', 'isActive'],
  },
  customModule: {
    type: 'customModule',
    model: 'customModule',
    keyFields: ['apiName'],
    compoundKey: 'tenantId_apiName',
    payloadFields: ['apiName', 'label', 'pluralLabel', 'description', 'icon', 'isActive'],
  },
  globalSet: {
    type: 'globalSet',
    model: 'globalPicklistSet',
    keyFields: ['name'],
    compoundKey: 'tenantId_name',
    payloadFields: ['name', 'options', 'isActive'],
  },
  relatedList: {
    type: 'relatedList',
    model: 'relatedListConfig',
    keyFields: ['module', 'name'],
    payloadFields: [
      'module', 'name', 'relatedModule', 'displayFields', 'sortBy',
      'visibleToProfiles', 'sortOrder', 'isActive',
    ],
  },
};

export function adapterFor(type: string): ObjectAdapter {
  const adapter = OBJECT_ADAPTERS[type as PromotableObjectType];
  if (!adapter) {
    throw new ValidationError(
      `unknown object type '${type}'; promotable types are ${Object.keys(OBJECT_ADAPTERS).join(', ')}`
    );
  }
  return adapter;
}

/** The natural key of an object, as a plain object a Prisma where-clause accepts. */
export function naturalKey(adapter: ObjectAdapter, payload: Record<string, unknown>): Record<string, unknown> {
  const key: Record<string, unknown> = {};
  for (const field of adapter.keyFields) {
    const value = payload[field];
    if (value === undefined || value === null || value === '') {
      throw new ValidationError(
        `${adapter.type}: payload is missing natural-key field '${field}'; a promotion cannot address the object without it`
      );
    }
    key[field] = value;
  }
  return key;
}

/** Human-readable key, e.g. `contact.email` or `account:Default`. */
export function keyString(adapter: ObjectAdapter, payload: Record<string, unknown>): string {
  return adapter.keyFields.map((f) => String(payload[f] ?? '')).join('.');
}

/** Only the fields a promotion owns, in a stable order. */
export function project(adapter: ObjectAdapter, row: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  for (const field of adapter.payloadFields) {
    if (row[field] !== undefined) out[field] = row[field];
  }
  return out;
}
