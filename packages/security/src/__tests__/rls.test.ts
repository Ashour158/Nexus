import { describe, it, expect, vi } from 'vitest';
import {
  setRlsContext,
  getRlsContext,
  clearRlsContext,
  runWithRls,
  buildRlsSessionSql,
  buildCrossTenantSessionSql,
  withTenantSession,
  withCrossTenantSession,
  TENANT_GUC,
} from '../rls.js';

describe('RLS context', () => {
  it('sets and gets RLS context', () => {
    const ctx = { tenantId: 't1', userId: 'u1' };
    setRlsContext(ctx);
    expect(getRlsContext()).toEqual(ctx);
    clearRlsContext();
    expect(getRlsContext()).toBeUndefined();
  });

  it('scopes context to the callback', async () => {
    await runWithRls({ tenantId: 't2' }, async () => {
      expect(getRlsContext()?.tenantId).toBe('t2');
    });
    expect(getRlsContext()).toBeUndefined();
  });
});

describe('buildRlsSessionSql', () => {
  it('uses the same GUC name the policies read, and SET LOCAL semantics', () => {
    const sql = buildRlsSessionSql({ tenantId: 't1', userId: 'u1' });
    expect(sql).toHaveLength(2);
    // `true` = transaction-local. A session-scoped set would leak across pooled
    // connections, so this flag is part of the contract.
    expect(sql[0]).toBe(`SELECT set_config('${TENANT_GUC}', 't1', true)`);
    expect(sql[1]).toBe("SELECT set_config('app.current_user_id', 'u1', true)");
    expect(TENANT_GUC).toBe('app.current_tenant_id');
  });

  it('omits the user statement when no user is given', () => {
    expect(buildRlsSessionSql({ tenantId: 't1' })).toHaveLength(1);
  });

  it('rejects values that could break out of the literal', () => {
    expect(() => buildRlsSessionSql({ tenantId: "t1'; DROP TABLE users; --" })).toThrow('Invalid characters');
    expect(() => buildRlsSessionSql({ tenantId: 't1\nmalicious' })).toThrow('Invalid characters');
    expect(() => buildRlsSessionSql({ tenantId: 't1\\x00' })).toThrow('Invalid characters');
  });

  it('escapes single quotes rather than throwing', () => {
    expect(buildRlsSessionSql({ tenantId: "o'brien" })[0]).toContain("'o''brien'");
  });
});

describe('cross-tenant session', () => {
  it('is an explicit, greppable opt-out', () => {
    expect(buildCrossTenantSessionSql()).toEqual(["SELECT set_config('app.cross_tenant', 'on', true)"]);
  });

  it('requires a written reason', async () => {
    const prisma = { $transaction: vi.fn() };
    await expect(withCrossTenantSession(prisma as never, '  ', async () => 1)).rejects.toThrow('reason');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('withTenantSession', () => {
  it('binds the tenant before running the caller and passes the tx through', async () => {
    const executed: string[] = [];
    const tx = {
      $executeRawUnsafe: async (query: string) => {
        executed.push(query);
      },
    };
    const prisma = {
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    };

    const result = await withTenantSession(prisma as never, { tenantId: 'tenant-a' }, async (client) => {
      expect(client).toBe(tx);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(executed).toEqual([`SELECT set_config('${TENANT_GUC}', 'tenant-a', true)`]);
  });
});
