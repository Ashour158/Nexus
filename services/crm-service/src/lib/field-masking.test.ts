import { describe, expect, it, vi } from 'vitest';

import { getReadBlockedFields, maskFieldPermissions } from './write-guards.js';

/**
 * What a masked field looks like on the wire.
 *
 * The screen that configures field permissions is only honest if the row it
 * writes changes the payload a restricted user receives. These tests pin the
 * observable shape: the key is ABSENT, not null, so a caller can tell "not
 * permitted" from "empty" — and the default-allow / most-permissive-role rules
 * the settings screen has to describe in words are the same rules asserted here.
 */

function prismaWith(rows: Array<{ field: string; canRead: boolean }>) {
  return { fieldPermission: { findMany: vi.fn(async () => rows) } } as never;
}

const contact = { id: 'c1', firstName: 'Layla', phone: '+20 100 322 5120', annualRevenue: 120_000 };

describe('maskFieldPermissions', () => {
  it('omits a denied field from the payload instead of nulling it', async () => {
    const out = (await maskFieldPermissions(
      prismaWith([{ field: 'phone', canRead: false }]),
      'tenant-1',
      'contact',
      { ...contact },
      ['SALES']
    )) as Record<string, unknown>;

    expect('phone' in out).toBe(false);
    expect(out.phone).toBeUndefined();
    expect(out.firstName).toBe('Layla');
  });

  it('leaves a field readable when no rule denies it', async () => {
    const out = (await maskFieldPermissions(
      prismaWith([{ field: 'phone', canRead: true }]),
      'tenant-1',
      'contact',
      { ...contact },
      ['SALES']
    )) as Record<string, unknown>;

    expect(out.phone).toBe(contact.phone);
  });

  it('lets the most permissive role win', async () => {
    const out = (await maskFieldPermissions(
      prismaWith([
        { field: 'phone', canRead: false },
        { field: 'phone', canRead: true },
      ]),
      'tenant-1',
      'contact',
      { ...contact },
      ['SALES', 'MANAGER']
    )) as Record<string, unknown>;

    expect(out.phone).toBe(contact.phone);
  });

  it('never masks an administrator', async () => {
    const out = (await maskFieldPermissions(
      prismaWith([{ field: 'phone', canRead: false }]),
      'tenant-1',
      'contact',
      { ...contact },
      ['ADMIN']
    )) as Record<string, unknown>;

    expect(out.phone).toBe(contact.phone);
  });

  it('is default-allow when the tenant has no rows for the caller', async () => {
    const out = (await maskFieldPermissions(
      prismaWith([]),
      'tenant-1',
      'contact',
      { ...contact },
      ['SALES']
    )) as Record<string, unknown>;

    expect(out.phone).toBe(contact.phone);
  });
});

describe('linked contact field permissions', () => {
  it('excludes normalized values and lookup keys from nested and direct payloads', async () => {
    const prisma = prismaWith(['phone', 'mobile', 'email'].map(field => ({ field, canRead: false })));
    const blocked = await getReadBlockedFields(prisma, 'tenant-1', 'contact', ['SALES']);
    const keys = ['phone', 'phoneRaw', 'phoneE164', 'phoneHash', 'mobile', 'mobileE164',
      'mobileHash', 'email', 'emailHash', 'emails'];
    expect(blocked).toEqual(new Set(keys));
    const row = { id: 'c1', ...Object.fromEntries(keys.map(key => [key, 'restricted'])) };
    expect(await maskFieldPermissions(prisma, 'tenant-1', 'contact', row, ['SALES']))
      .toEqual({ id: 'c1', emails: [] });
  });

  it('preserves allowed fields even when another field is denied', async () => {
    const prisma = prismaWith([{field:'phone',canRead:false},{field:'email',canRead:true}]);
    expect(await getReadBlockedFields(prisma, 'tenant-1', 'contact', ['SALES']))
      .toEqual(new Set(['phone','phoneRaw','phoneE164','phoneHash']));
  });
});
