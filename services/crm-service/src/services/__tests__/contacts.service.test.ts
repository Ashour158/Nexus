import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictError, NotFoundError } from '@nexus/service-utils';
import { createContactsService } from '../contacts.service.js';

const TENANT = 'tenant_1';

function makeContact(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'contact_1',
    tenantId: TENANT,
    ownerId: 'user_1',
    accountId: 'account_1',
    firstName: 'Salma',
    lastName: 'Farid',
    email: 'salma@example.com',
    phone: null,
    mobile: null,
    jobTitle: 'Head of CX',
    department: 'CX',
    linkedInUrl: null,
    twitterHandle: null,
    country: 'EG',
    city: 'Cairo',
    address: null,
    timezone: 'Africa/Cairo',
    preferredChannel: 'email',
    doNotEmail: false,
    doNotCall: false,
    gdprConsent: true,
    gdprConsentAt: new Date('2026-01-01T00:00:00Z'),
    customFields: {},
    tags: ['Retail'],
    isActive: true,
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function buildPrismaMock() {
  return {
    $transaction: async function<T>(run: (tx: unknown) => Promise<T>) { return run(this); },
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'account_1' }]),
    lead: { findMany: vi.fn().mockResolvedValue([]) },
    account: { findFirst: vi.fn() },
    fieldPermission: { findMany: vi.fn() },
    contact: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirstOrThrow: vi.fn(),
    },
    fieldChangeLog: { createMany: vi.fn() },
    customFieldDefinition: { findMany: vi.fn().mockResolvedValue([]) },
    validationRule: { findMany: vi.fn().mockResolvedValue([]) },
  };
}

function buildProducerMock() {
  return { publish: vi.fn().mockResolvedValue(undefined) };
}

function makeService() {
  const prisma = buildPrismaMock();
  const producer = buildProducerMock();
  const service = createContactsService(prisma as never, producer as never);
  return { prisma, producer, service };
}

describe('contacts service hardening', () => {
  let ctx: ReturnType<typeof makeService>;

  it('counts only shared contacts and excludes hidden phone values from search', async () => {
    ctx.prisma.contact.findMany.mockResolvedValue([
      makeContact({id:'hidden',phone:'456789'}), makeContact({id:'mine',phone:'456789',phoneRaw:'456789',phoneE164:'+20456789',phoneHash:'lookup'}),
    ]);
    ctx.prisma.fieldPermission.findMany.mockResolvedValue([{ field: 'phone', canRead: false }]);
    const query = (search?: string) => ctx.service.listContacts(TENANT, {isActive:true,search},
      {page:1,limit:1,sortDir:'asc'}, {roles:['READ_ONLY']} as never, async rows => rows.filter(row=>row.id==='mine'));
    expect(await query('456789')).toMatchObject({total:0,data:[]});
    const result = await query();
    expect(result).toMatchObject({total:1,data:[{id:'mine'}]});
    for (const key of ['phone','phoneRaw','phoneE164','phoneHash']) expect(result.data[0]).not.toHaveProperty(key);
  });

  beforeEach(() => {
    ctx = makeService();
  });

  it('requires contact creation to link to an account in the same tenant', async () => {
    await expect(
      ctx.service.createContact(TENANT, {
        firstName: 'Salma',
        lastName: 'Farid',
        ownerId: 'user_1',
        email: 'salma@example.com',
        customFields: {},
        tags: [],
      } as never)
    ).rejects.toBeInstanceOf(NotFoundError);

    ctx.prisma.account.findFirst.mockResolvedValue(null);

    await expect(
      ctx.service.createContact(TENANT, {
        firstName: 'Salma',
        lastName: 'Farid',
        ownerId: 'user_1',
        accountId: 'missing_account',
        email: 'salma@example.com',
        customFields: {},
        tags: [],
      } as never)
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(ctx.prisma.contact.create).not.toHaveBeenCalled();
  });

  it('prevents duplicate contacts by tenant-scoped email', async () => {
    ctx.prisma.account.findFirst.mockResolvedValue({ id: 'account_1', tenantId: TENANT });
    ctx.prisma.contact.findFirst.mockResolvedValue(makeContact());

    await expect(
      ctx.service.createContact(TENANT, {
        firstName: 'Salma',
        lastName: 'Farid',
        ownerId: 'user_1',
        accountId: 'account_1',
        email: 'salma@example.com',
        customFields: {},
        tags: [],
      } as never)
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('indexes both phones, then clears the obsolete keys on phone removal', async () => {
    const row = makeContact({ phone: '010 1234 5678', mobile: '+966 055 123 4567' });
    ctx.prisma.account.findFirst.mockResolvedValue({ id: 'account_1' });
    ctx.prisma.contact.create.mockResolvedValue(row);
    ctx.prisma.contact.findUnique.mockResolvedValue(row);
    ctx.prisma.contact.findFirst.mockResolvedValueOnce(null).mockResolvedValue(row);
    ctx.prisma.contact.update.mockResolvedValue(row);
    await ctx.service.createContact(TENANT, row as never);
    expect(ctx.prisma.contact.create.mock.calls[0]?.[0].data).toMatchObject({
      phoneRaw: row.phone, phoneE164: '+201012345678', mobileE164: '+966551234567',
      phoneHash: expect.any(String), mobileHash: expect.any(String),
    });
    await ctx.service.updateContact(TENANT, row.id, { phone: null } as never);
    expect(ctx.prisma.contact.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ phone: null, phoneRaw: null, phoneE164: null, phoneHash: null }),
    }));
  });

  it('inherits suppression across lead and contact even when the form asserts a grant', async () => {
    ctx.prisma.lead.findMany.mockResolvedValue([{ id: 'other', email: ' SALMA@example.com ' }]);
    ctx.prisma.account.findFirst.mockResolvedValue({ id: 'account_1', tenantId: TENANT });
    ctx.prisma.contact.create.mockResolvedValue(makeContact());
    ctx.prisma.contact.findUnique.mockResolvedValue(makeContact());
    await ctx.service.createContact(TENANT, {
      firstName: 'Salma', lastName: 'Farid', ownerId: 'user_1',
      accountId: 'account_1', email: 'salma@example.com', gdprConsent: true, tags: [],
    } as never);
    const data = ctx.prisma.contact.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ gdprConsent: false, gdprConsentAt: null, doNotEmail: true, doNotCall: true });
    expect(data.consents).toBeUndefined();
  });

  it('creates primary email records and publishes contact.created', async () => {
    const created = makeContact();
    ctx.prisma.account.findFirst.mockResolvedValue({ id: 'account_1', tenantId: TENANT });
    ctx.prisma.contact.findFirst.mockResolvedValue(null);
    ctx.prisma.contact.create.mockResolvedValue(created);
    ctx.prisma.contact.findUnique.mockResolvedValue(created);
    ctx.prisma.contact.update.mockResolvedValue(created);

    await ctx.service.createContact(TENANT, {
      firstName: 'Salma',
      lastName: 'Farid',
      ownerId: 'user_1',
      accountId: 'account_1',
      email: 'salma@example.com',
      customFields: {},
      tags: [],
    } as never);

    expect(ctx.prisma.contact.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          accountId: 'account_1',
          gdprConsent: false, gdprConsentAt: null,
          emails: {
            create: [expect.objectContaining({ email: 'salma@example.com', isPrimary: true })],
          },
        }),
      })
    );
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.stringContaining('contacts'),
      expect.objectContaining({
        type: 'contact.created',
        tenantId: TENANT,
        payload: expect.objectContaining({ contactId: 'contact_1', accountId: 'account_1' }),
      })
    );
  });

  it('records account reassignment, consent changes, and publishes contact.updated', async () => {
    const existing = makeContact({ accountId: 'account_1', gdprConsent: false, gdprConsentAt: null });
    const updated = makeContact({ accountId: 'account_2', gdprConsent: true });
    ctx.prisma.contact.findFirst.mockResolvedValue(existing);
    ctx.prisma.account.findFirst.mockResolvedValue({ id: 'account_2', tenantId: TENANT });
    ctx.prisma.contact.update.mockResolvedValue(updated);
    ctx.prisma.contact.findUnique.mockResolvedValue(updated);

    await ctx.service.updateContact(
      TENANT,
      'contact_1',
      { accountId: 'account_2', gdprConsent: true } as never,
      'user_1',
      'Sara Manager'
    );

    expect(ctx.prisma.fieldChangeLog.createMany).toHaveBeenCalled();
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.stringContaining('contacts'),
      expect.objectContaining({
        type: 'contact.updated',
        payload: expect.objectContaining({
          contactId: 'contact_1',
          accountId: 'account_2',
          changedFields: expect.arrayContaining(['accountId', 'gdprConsent']),
        }),
      })
    );
  });

  it('publishes contact.archived and contact.restored for lifecycle governance', async () => {
    const archived = makeContact({ deletedAt: new Date('2026-02-01T00:00:00Z'), isActive: false });
    ctx.prisma.contact.findFirst.mockResolvedValue(makeContact());
    ctx.prisma.contact.update.mockResolvedValue(archived);
    ctx.prisma.contact.updateMany.mockResolvedValue({ count: 1 });
    ctx.prisma.contact.findFirstOrThrow.mockResolvedValue(makeContact());

    await ctx.service.deleteContact(TENANT, 'contact_1');
    await ctx.service.restoreContact(TENANT, 'contact_1');

    expect(ctx.prisma.contact.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deletedAt: expect.any(Date),
          isActive: false,
        }),
      })
    );
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.stringContaining('contacts'),
      expect.objectContaining({ type: 'contact.archived', tenantId: TENANT })
    );
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.stringContaining('contacts'),
      expect.objectContaining({ type: 'contact.restored', tenantId: TENANT })
    );
  });
});
