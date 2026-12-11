/**
 * Record-level sharing: the decision itself, and what happens when the decision
 * cannot be made.
 *
 * WHAT IS PROVEN
 *   1. FAIL-CLOSED DEFAULT: a module with no OrgWideDefault row is PRIVATE. A
 *      colleague with no share, no rule and no hierarchy access is denied, on
 *      every module including activity. This used to return allow.
 *   2. The owner, an admin, a manual share, a matching rule and a manager with
 *      hierarchy access all still get through, so fail-closed is not a lockout.
 *   3. A module configured PUBLIC_READ_WRITE keeps today's behaviour, which is
 *      what the backfill migration writes for existing tenants.
 *   4. A failed context load THROWS. It never resolves to allow and never
 *      resolves to an empty, silently-unfiltered list.
 *
 * No database: the decision is pure, and the load failure is simulated with a
 * stub that rejects. The database half lives in
 * src/__tests__/record-sharing.test.ts.
 */

import { describe, expect, it } from 'vitest';
import type { JwtPayload } from '@nexus/shared-types';
import {
  canAccessRecord,
  decideAccess,
  filterReadableRecords,
  SharingCheckUnavailableError,
  type SharingContext,
  DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED,
} from '../sharing.js';

const jwt = (o: Partial<JwtPayload> = {}): JwtPayload =>
  ({
    sub: 'user-b',
    tenantId: 'tenant-a',
    roles: ['SALES_REP'],
    permissions: ['accounts:read', 'contacts:read', 'deals:read', 'leads:read', 'activities:read'],
    ...o,
  }) as JwtPayload;

const empty: SharingContext = { owd: null, rules: [], shares: new Map() };
const publicRw: SharingContext = { owd: { accessLevel: 'PUBLIC_READ_WRITE', grantHierarchyAccess: true }, rules: [], shares: new Map() };
const privateOwd: SharingContext = { owd: { accessLevel: 'PRIVATE', grantHierarchyAccess: true }, rules: [], shares: new Map() };
const record = { id: 'record-1', ownerId: 'user-a' };

describe('decideAccess: the fail-closed default', () => {
  it('DENIES a colleague when the module has no OrgWideDefault row', () => {
    expect(decideAccess(empty, jwt(), record, 'read')).toBe(false);
    expect(decideAccess(empty, jwt(), record, 'write')).toBe(false);
  });

  it('DENIES a colleague on a PRIVATE module', () => {
    expect(decideAccess(privateOwd, jwt(), record, 'read')).toBe(false);
  });

  it('ALLOWS the owner, an admin, and a caller the module is public for', () => {
    expect(decideAccess(empty, jwt({ sub: 'user-a' }), record, 'write')).toBe(true);
    expect(decideAccess(privateOwd, jwt({ roles: ['ADMIN'] }), record, 'write')).toBe(true);
    expect(decideAccess(privateOwd, jwt({ roles: ['SUPER_ADMIN'] }), record, 'read')).toBe(true);
    expect(decideAccess(publicRw, jwt(), record, 'read')).toBe(true);
    expect(decideAccess(publicRw, jwt(), record, 'write')).toBe(true);
  });

  it('ALLOWS a manager over a subordinate, and denies the same manager over a stranger', () => {
    const subordinates = new Set(['user-a', 'user-c']);
    expect(decideAccess(empty, jwt({ sub: 'manager' }), record, 'read', subordinates)).toBe(true);
    expect(decideAccess(empty, jwt({ sub: 'manager' }), record, 'read', new Set(['user-c']))).toBe(false);
  });

  it('honours a manual share, and only at the level it grants', () => {
    const readOnly: SharingContext = {
      owd: null,
      rules: [],
      shares: new Map([['record-1', [{ recordId: 'record-1', granteeType: 'USER', granteeId: 'user-b', accessLevel: 'READ' }]]]),
    };
    expect(decideAccess(readOnly, jwt(), record, 'read')).toBe(true);
    expect(decideAccess(readOnly, jwt(), record, 'write')).toBe(false);
    const roleShare: SharingContext = {
      owd: null,
      rules: [],
      shares: new Map([['record-1', [{ recordId: 'record-1', granteeType: 'ROLE', granteeId: 'SALES_REP', accessLevel: 'READ_WRITE' }]]]),
    };
    expect(decideAccess(roleShare, jwt(), record, 'write')).toBe(true);
  });

  it('honours a matching sharing rule, and ignores one that targets someone else', () => {
    const rule = (targetValue: string, accessLevel = 'READ'): SharingContext => ({
      owd: null,
      rules: [{ sourceType: 'OWNER', sourceValue: 'user-a', targetType: 'ROLE', targetValue, accessLevel }],
      shares: new Map(),
    });
    expect(decideAccess(rule('SALES_REP'), jwt(), record, 'read')).toBe(true);
    expect(decideAccess(rule('SALES_REP'), jwt(), record, 'write')).toBe(false);
    expect(decideAccess(rule('SALES_MANAGER'), jwt(), record, 'read')).toBe(false);
  });

  it('matches a TERRITORY-sourced rule, which needs the record territory to be loaded', () => {
    const context: SharingContext = {
      owd: null,
      rules: [{ sourceType: 'TERRITORY', sourceValue: 'territory-9', targetType: 'ROLE', targetValue: 'SALES_REP', accessLevel: 'READ' }],
      shares: new Map(),
    };
    expect(decideAccess(context, jwt(), { ...record, territoryId: 'territory-9' }, 'read')).toBe(true);
    expect(decideAccess(context, jwt(), { ...record, territoryId: null }, 'read')).toBe(false);
  });
});

describe('canAccessRecord and filterReadableRecords: no silent allow', () => {
  const prismaDenied = {
    orgWideDefault: { findFirst: async () => null },
    sharingRule: { findMany: async () => [] },
    manualShare: { findMany: async () => [] },
  };
  const prismaBroken = {
    orgWideDefault: { findFirst: async () => { throw new Error('connection reset'); } },
    sharingRule: { findMany: async () => [] },
    manualShare: { findMany: async () => [] },
  };

  it('denies through canAccessRecord when nothing is configured', async () => {
    await expect(canAccessRecord(prismaDenied as never, 'tenant-a', jwt(), 'account', record, 'read')).resolves.toBe(false);
  });

  it('drops the row from a list when nothing is configured, instead of returning it', async () => {
    const rows = [record, { id: 'record-2', ownerId: 'user-b' }];
    const visible = await filterReadableRecords(prismaDenied as never, 'tenant-a', jwt(), 'activity', rows);
    expect(visible.map((r) => r.id)).toEqual(['record-2']);
  });

  it('THROWS rather than allowing when the context cannot be loaded', async () => {
    await expect(canAccessRecord(prismaBroken as never, 'tenant-a', jwt(), 'deal', record, 'read'))
      .rejects.toBeInstanceOf(SharingCheckUnavailableError);
    await expect(filterReadableRecords(prismaBroken as never, 'tenant-a', jwt(), 'deal', [record]))
      .rejects.toBeInstanceOf(SharingCheckUnavailableError);
  });

  it('loads manual shares for the whole page in one query', async () => {
    let shareQueries = 0;
    const prisma = {
      orgWideDefault: { findFirst: async () => null },
      sharingRule: { findMany: async () => [] },
      manualShare: {
        findMany: async () => {
          shareQueries += 1;
          return [{ recordId: 'record-2', granteeType: 'USER', granteeId: 'user-b', accessLevel: 'READ' }];
        },
      },
    };
    const rows = [record, { id: 'record-2', ownerId: 'user-a' }, { id: 'record-3', ownerId: 'user-a' }];
    const visible = await filterReadableRecords(prisma as never, 'tenant-a', jwt(), 'account', rows);
    expect(visible.map((r) => r.id)).toEqual(['record-2']);
    expect(shareQueries).toBe(1);
  });

  it('pins the unconfigured default as a named decision, not a fallthrough', () => {
    // If this ever changes, it is a product decision and the comment beside the
    // constant is where the reasoning lives. A silent flip either way fails here.
    expect(DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED).toBe('PRIVATE');
  });
});
