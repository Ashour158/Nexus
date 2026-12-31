import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ConflictError, NotFoundError, BusinessRuleError } from '@nexus/service-utils';
import { Prisma } from '../../../../../node_modules/.prisma/crm-client/index.js';
import * as external from '../../lib/territory-client.js';
import { createLeadsService } from '../leads.service.js';

vi.mock('../../lib/territory-router.js', () => ({
  assignLeadToTerritory: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../lib/data-quality.js', () => ({
  updateLeadDataQuality: vi.fn().mockResolvedValue(100),
  updateAccountDataQuality: vi.fn().mockResolvedValue(100),
  updateContactDataQuality: vi.fn().mockResolvedValue(100),
  updateDealDataQuality: vi.fn().mockResolvedValue(100),
}));

const TENANT = 'tenant_1';

function makeLead(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'lead_1',
    tenantId: TENANT,
    ownerId: 'user_1',
    firstName: 'Mariam',
    lastName: 'Youssef',
    email: 'mariam@example.com',
    phone: '+201000000000',
    company: 'Nova Trading',
    jobTitle: 'Procurement Manager',
    source: 'WEBSITE',
    rating: 'HOT',
    status: 'NEW',
    score: 60,
    industry: null,
    website: null,
    annualRevenue: null,
    employeeCount: null,
    country: null,
    city: null,
    address: null,
    linkedInUrl: null,
    twitterHandle: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    doNotContact: false,
    gdprConsent: true,
    gdprConsentAt: null,
    customFields: {},
    tags: [] as string[],
    deletedAt: null,
    territoryId: null,
    assignedTo: null,
    dataQualityScore: null,
    convertedAt: null,
    convertedToId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

function buildPrismaMock() {
  return {
    lead: {
      count: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    activity: { updateMany:vi.fn() },
    note: { updateMany:vi.fn() },
    account: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    contact: { create: vi.fn(), findFirst: vi.fn() },
    idempotencyKey: { create: vi.fn(), findFirst: vi.fn() },
    stage: { findFirst: vi.fn() },
    deal: { create: vi.fn() },
    fieldChangeLog: {
      createMany: vi.fn(),
    },
    customFieldDefinition: { findMany: vi.fn().mockResolvedValue([]) },
    validationRule: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
  };
}

function buildProducerMock() {
  return { publish: vi.fn().mockResolvedValue(undefined) } as unknown as {
    publish: ReturnType<typeof vi.fn>;
  };
}

function makeService() {
  const prisma = buildPrismaMock();
  prisma.$transaction.mockImplementation(async run => run(prisma));
  const producer = buildProducerMock();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const service = createLeadsService(prisma as any, producer as any);
  return { prisma, producer, service };
}

describe('leads service hardening', () => {
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ctx = makeService();
  });

  it('materializes a tenant-scoped external territory before linking its routed lead', async () => {
    const route = vi.spyOn(external, 'assignTerritory').mockResolvedValue({
      territoryId:'east', territoryName:'Cairo East',ownerId:'staff2',
    });
    const enabled = vi.spyOn(external,'isTerritoryRoutingEnabled').mockReturnValue(true);
    const createMany = vi.fn();
    const findLocalUser = vi.fn().mockResolvedValue({ id: 'staff2' });
    const mirror = {id:'east',tenantId:TENANT,assignmentMode:'manual',description:'Managed by territory-service',name:'Cairo East'};
    Object.assign(ctx.prisma, {
      salesRep:{findFirst:vi.fn().mockResolvedValue(null)},
      user:{findFirst:findLocalUser},
      territory:{createMany,findFirstOrThrow:vi.fn().mockResolvedValue(mirror)},
    });
    const lead = makeLead({city:'Cairo',country:'EG',customFields:{routingRegion:'East',routingPostalCode:'12345'}});
    ctx.prisma.lead.create.mockResolvedValue(lead);
    ctx.prisma.lead.update.mockImplementation(async ({data})=>({...lead,...data}));
    try {
      const verifyTerritoryOwner = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const input = {...lead, assignmentMode:'auto', verifyTerritoryOwner} as never;
      await ctx.service.createLead(TENANT,input,true);
      expect(createMany).not.toHaveBeenCalled();
      const result=await ctx.service.createLead(TENANT,input,true);
      expect(verifyTerritoryOwner).toHaveBeenCalledWith('staff2');
      expect(findLocalUser).not.toHaveBeenCalled();
      expect(route).toHaveBeenCalledWith(TENANT,'lead',expect.objectContaining({
        city:'Cairo',country:'EG',region:'East',postalCode:'12345',
      }));
      expect(createMany).toHaveBeenCalledWith({data:[mirror],skipDuplicates:true});
      expect(createMany).toHaveBeenCalledBefore(ctx.prisma.lead.update);
      expect(result).toMatchObject({territoryId:'east',ownerId:'staff2',needsAssignment:false});
      expect(ctx.producer.publish).toHaveBeenCalledWith(expect.any(String),expect.objectContaining({
        type:'lead.created',payload:expect.objectContaining({routingManagedByCrm:true}),
      }));
      expect(ctx.producer.publish).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        type: 'lead.assigned', payload: expect.objectContaining({
          leadId: 'lead_1', ownerId: 'staff2', status: 'NEW', source: 'WEBSITE',
        }),
      }));
    } finally {
      route.mockRestore();
      enabled.mockRestore();
    }
  });

  it('round robins across two eligible members and never spends a turn on a failed insert', async () => {
    let cursor = 0;
    const update = vi.fn(async () => { cursor++; });
    Object.assign(ctx.prisma, {
      $queryRaw: vi.fn(),
      salesRep: { findMany: async () => [], findFirst: async () => null },
      assignmentRule: {
        findMany: async () => [{id: 'rule', strategy: 'ROUND_ROBIN', assigneePool: ['one','inactive','two'], cursor}],
        update,
      },
    });
    const create = () => ctx.service.createLead(TENANT, {
      ...makeLead(), assignmentMode: 'auto', directory: new Set(['one','two']),
    } as never, true);
    ctx.prisma.lead.create.mockRejectedValueOnce(new Error('insert failed'));
    await expect(create()).rejects.toThrow('insert failed');
    expect(update).not.toHaveBeenCalled();
    ctx.prisma.lead.create.mockImplementation(async ({data}) => makeLead(data));
    const owners: string[] = [];
    for (let i = 0; i < 6; i++) owners.push((await create()).ownerId);
    expect(owners).toEqual(['one','two','one','two','one','two']);
    expect(cursor).toBe(6);
  });

  it('loads archived opt-outs when displaying a case-variant email', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValue(makeLead({gdprConsent: true}));
    ctx.prisma.lead.findMany.mockResolvedValue([{ id:'archived', email:'MARIAM@EXAMPLE.COM' }]);
    const lead = await ctx.service.getLeadById(TENANT, 'lead_1');
    expect(lead).toMatchObject({doNotContact:true,gdprConsent:false});
  });

  it('detects duplicate leads by exact phone without matching a shared suffix', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValue(makeLead());
    const matches = await ctx.service.findDuplicateLeads(TENANT, { phone: '010 1234 5678', country: 'EG' });
    expect(matches[0]?.matchReason).toBe('phone');
    expect(ctx.prisma.lead.findFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT, phoneHash: expect.any(String), deletedAt: null, convertedAt: null },
    });
  });

  it('rejects duplicate leads by email unless force is enabled', async () => {
    ctx.prisma.lead.findMany.mockResolvedValueOnce([makeLead({ email: 'MARIAM@EXAMPLE.COM' })]);

    await expect(
      ctx.service.createLead(TENANT, {
        firstName: 'Mariam',
        lastName: 'Youssef',
        email: 'mariam@example.com',
        phone: '+201000000000',
        company: 'Nova Trading',
        ownerId: 'user_1',
        source: 'WEBSITE',
        rating: 'HOT',
        customFields: {},
        tags: [],
      } as never)
    ).rejects.toBeInstanceOf(ConflictError);

    ctx.prisma.lead.findFirst.mockReset();
    ctx.prisma.lead.create.mockResolvedValue(makeLead({ id: 'lead_forced' }));

    await ctx.service.createLead(
      TENANT,
      {
        firstName: 'Mariam',
        lastName: 'Youssef',
        email: 'mariam@example.com',
        phone: '+201000000000',
        company: 'Nova Trading',
        ownerId: 'user_1',
        source: 'WEBSITE',
        rating: 'HOT',
        annualRevenue: 2500000,
        customFields: {},
        tags: [],
      } as never,
      true
    );

    expect(ctx.prisma.lead.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          annualRevenue: expect.any(Prisma.Decimal),
        }),
      })
    );
  });

  it('records field history and publishes lead.updated on update', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValue(makeLead({ status: 'NEW', score: 60 }));
    ctx.prisma.lead.update.mockResolvedValue(makeLead({ status: 'QUALIFIED', score: 82, source: 'EVENT' }));

    const result = await ctx.service.updateLead(
      TENANT,
      'lead_1',
      { status: 'QUALIFIED', score: 82, source: 'EVENT' } as never,
      'user_1',
      'Sales Manager'
    );

    expect(result.status).toBe('QUALIFIED');
    expect(ctx.prisma.fieldChangeLog.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ objectType: 'lead', fieldName: 'status' }),
          expect.objectContaining({ objectType: 'lead', fieldName: 'score' }),
        ]),
      })
    );
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        type: 'lead.updated',
        tenantId: TENANT,
        payload: expect.objectContaining({
          leadId: 'lead_1',
          source: 'EVENT',
          changedFields: expect.arrayContaining(['status', 'score', 'source']),
        }),
      })
    );
  });

  it.each(['QUALIFIED', 'UNQUALIFIED'] as const)('publishes the saved state on %s', async (status) => {
    ctx.prisma.lead.findFirst.mockResolvedValue(makeLead());
    ctx.prisma.lead.update.mockResolvedValue(makeLead({ status, source: 'EVENT' }));
    await ctx.service.transitionLeadStatus(TENANT, 'lead_1', status);
    expect(ctx.producer.publish).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      type: 'lead.' + status.toLowerCase(), tenantId: TENANT,
      payload: expect.objectContaining({ leadId: 'lead_1', ownerId: 'user_1', status, source: 'EVENT' }),
    }));
  });

  it('soft archives and restores leads with events', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValue(makeLead());
    ctx.prisma.lead.update.mockResolvedValue(makeLead({ deletedAt: new Date() }));
    ctx.prisma.lead.updateMany.mockResolvedValue({ count: 1 });
    ctx.prisma.lead.findFirstOrThrow.mockResolvedValue(makeLead());

    await ctx.service.deleteLead(TENANT, 'lead_1');
    ctx.prisma.lead.update.mockResolvedValue(makeLead());
    const restored = await ctx.service.restoreLead(TENANT, 'lead_1', 'user_1');
    expect(ctx.prisma.lead.update).toHaveBeenLastCalledWith({
      where: { id: 'lead_1', tenantId: TENANT, ownerId: 'user_1', deletedAt: { not: null }, archiveHeldAt: null },
      data: { deletedAt: null, deletedBy: null, deletedByName: null },
    });

    expect(restored.id).toBe('lead_1');
    expect(ctx.prisma.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ deletedAt: expect.any(Date) }),
      })
    );
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: 'lead.archived', tenantId: TENANT, payload: expect.objectContaining({ source: 'WEBSITE' }) })
    );
    expect(ctx.producer.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: 'lead.restored', tenantId: TENANT, payload: expect.objectContaining({ source: 'WEBSITE' }) })
    );
  });

  it('converts without an opportunity and records the account/contact links', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead());
    ctx.prisma.$transaction.mockImplementation(async (run: any) => run(ctx.prisma));
    ctx.prisma.lead.updateMany.mockResolvedValue({ count: 1 });
    ctx.prisma.account.create.mockResolvedValue({ id: 'account' });
    ctx.prisma.contact.create.mockResolvedValue({ id: 'contact' });
    ctx.prisma.lead.findFirstOrThrow.mockResolvedValue(makeLead({ status: 'CONVERTED', source: 'EVENT' }));
    const result = await ctx.service.convertLead(TENANT, 'lead_1', { createDeal: false });
    expect(ctx.producer.publish).toHaveBeenCalledWith(expect.any(String), {
      type: 'lead.converted', tenantId: TENANT,
      payload: expect.objectContaining({
        leadId: 'lead_1', accountId: 'account', contactId: 'contact',
        ownerId: 'user_1', source: 'EVENT', status: 'CONVERTED',
      }),
    });
    expect(result.deal).toBeNull();
    expect(ctx.prisma.deal.create).not.toHaveBeenCalled();
    expect(ctx.prisma.stage.findFirst).not.toHaveBeenCalled();
    expect(ctx.prisma.idempotencyKey.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ response: { accountId: 'account', contactId: 'contact', dealId: null } }),
    });
  });

  it('publishes exactly one deal.created when a lead is converted: the outbox write owns it, not the service', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead());
    // Run the callback against the same mock so `tx` is the extended client.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx.prisma.$transaction.mockImplementation(async (fn: any) => fn(ctx.prisma));
    ctx.prisma.lead.updateMany.mockResolvedValue({ count: 1 });
    ctx.prisma.account.create.mockResolvedValue({ id: 'acct_1', name: 'Nova Trading' });
    ctx.prisma.contact.create.mockResolvedValue({ id: 'contact_1' });
    ctx.prisma.stage.findFirst.mockResolvedValue({
      id: 'stage_1',
      pipelineId: 'pipe_1',
      probability: 40,
      pipeline: { tenantId: TENANT, currency: 'EGP', isActive: true },
    });
    ctx.prisma.deal.create.mockResolvedValue({
      id: 'deal_9',
      tenantId: TENANT,
      name: 'Nova Trading Opportunity',
      ownerId: 'user_1',
      accountId: 'acct_1',
      amount: 12500.5,
      currency: 'EGP',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
    });
    ctx.prisma.lead.update.mockResolvedValue(makeLead({ status: 'CONVERTED' }));
    ctx.prisma.lead.findFirstOrThrow.mockResolvedValue(
      makeLead({ status: 'CONVERTED', convertedToId: 'acct_1' })
    );

    const result = await ctx.service.convertLead(TENANT, 'lead_1', {
      createDeal: true,
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
    } as never);

    expect(result.deal?.id).toBe('deal_9');
    expect(ctx.prisma.deal.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ currency: 'EGP', probability: 40 }),
    }));

    const publishedTypes = ctx.producer.publish.mock.calls.map(
      (call) => (call[1] as { type: string }).type
    );
    // The conversion event still goes out from the service.
    expect(publishedTypes).toContain('lead.converted');
    // `deal.created` is published by the Prisma extension's outbox write for the
    // `tx.deal.create` inside the transaction, not from here. Two publishers meant
    // every consumer saw one creation twice with different payloads and different
    // event ids (a duplicate analytics row with an empty deal id, a duplicate
    // workflow execution). This is the assertion that keeps it at one.
    expect(publishedTypes.filter((type) => type === 'deal.created')).toHaveLength(0);
  });

  it('rejects a conversion whose stage belongs to another pipeline before anything is written', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx.prisma.$transaction.mockImplementation(async (fn: any) => fn(ctx.prisma));
    ctx.prisma.stage.findFirst.mockResolvedValue({
      id: 'stage_1',
      pipelineId: 'pipe_other',
      probability: 40,
    });
    // Stubbed so that, if the conversion ever reaches the transaction, the
    // account and contact inserts succeed and the failure is about the guard
    // rather than about an undefined mock return.
    ctx.prisma.account.create.mockResolvedValue({ id: 'acct_1', name: 'Nova Trading' });
    ctx.prisma.contact.create.mockResolvedValue({ id: 'contact_1' });

    await expect(
      ctx.service.convertLead(TENANT, 'lead_1', {
        createDeal: true,
        pipelineId: 'pipe_1',
        stageId: 'stage_1',
      } as never)
    ).rejects.toBeInstanceOf(BusinessRuleError);

    // The account and contact inserts are what make the Prisma extension write
    // account.created and contact.created to the outbox, and that write runs on
    // the base client, outside this transaction - so it would survive the
    // rollback and consumers would see a row that does not exist. Rejecting the
    // conversion must therefore happen before the transaction opens at all.
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
    expect(ctx.prisma.account.create).not.toHaveBeenCalled();
    expect(ctx.prisma.contact.create).not.toHaveBeenCalled();
    expect(ctx.producer.publish.mock.calls).toHaveLength(0);
  });

  it('throws NotFoundError when restoring a non-archived or missing lead', async () => {
    ctx.prisma.lead.update.mockRejectedValue({ code: 'P2025' });

    await expect(ctx.service.restoreLead(TENANT, 'missing')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('blocks conversion without recorded consent before creating related records', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead({ gdprConsent: false }));
    await expect(ctx.service.convertLead(TENANT, 'lead_1', { createDeal: false })).rejects.toThrow(/consent/i);
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rechecks consent and eligibility in the atomic claim before creating linked records', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead());
    ctx.prisma.$transaction.mockImplementation(async (run: any) => run(ctx.prisma));
    ctx.prisma.lead.updateMany.mockResolvedValue({ count: 0 });
    await expect(ctx.service.convertLead(TENANT, 'lead_1', { createDeal: false })).rejects.toThrow(/eligible/);
    expect(ctx.prisma.lead.updateMany.mock.calls[0][0].where).toMatchObject({
      tenantId: TENANT, id: 'lead_1', deletedAt: null, doNotContact: false, gdprConsent: true,
      status: { notIn: ['CONVERTED', 'UNQUALIFIED'] },
    });
    expect(ctx.prisma.account.create).not.toHaveBeenCalled();
    expect(ctx.prisma.contact.create).not.toHaveBeenCalled();
  });

  it('rejects converting an UNQUALIFIED lead before opening a transaction', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead({ status: 'UNQUALIFIED' }));

    await expect(
      ctx.service.convertLead(TENANT, 'lead_1', { createDeal: false } as never)
    ).rejects.toThrow(/Unqualified leads/);
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects converting a Do Not Contact lead before opening a transaction', async () => {
    ctx.prisma.lead.findFirst.mockResolvedValueOnce(makeLead({ doNotContact: true }));

    await expect(
      ctx.service.convertLead(TENANT, 'lead_1', { createDeal: false } as never)
    ).rejects.toThrow(/Do Not Contact/);
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
  });
});

