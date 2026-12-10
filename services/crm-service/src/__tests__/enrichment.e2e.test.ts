/**
 * Data enrichment: the job runs, writes enriched fields, records what it changed,
 * and refuses to touch a field the tenant restricted.
 *
 * The masking assertions are the point of this suite. Enrichment writing over a
 * field that field-level permissions protect is the kind of defect that only
 * shows up in front of a customer, so every "it refuses" assertion here is backed
 * by reading the column back from Postgres, not by trusting the response body.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { ROLE_PERMISSIONS } from '@nexus/service-utils';
import { buildCrmApp, resetCrmDb, type CrmTestApp } from './support/crm-app.js';
import { CRM_DB_URL, TENANT_A, TENANT_B, authHeader, describeWithDb } from './support/harness.js';
import { enrichContact } from '../lib/enrichment.engine.js';
import { StubEnrichmentProvider } from '../lib/enrichment/provider.js';

describeWithDb('data enrichment', CRM_DB_URL, () => {
  let ctx: CrmTestApp;
  let admin: Record<string, string>;

  beforeAll(async () => {
    ctx = await buildCrmApp();
    admin = authHeader(ctx.app);
  });

  afterAll(async () => {
    await ctx?.close();
  });

  beforeEach(async () => {
    await resetCrmDb(ctx.prisma);
    ctx.producer.published.length = 0;
    // The stub is selected explicitly, never as a fallback: CI needs no key.
    process.env.ENRICHMENT_PROVIDER = 'stub';
    delete process.env.CLEARBIT_API_KEY;
    delete process.env.APOLLO_API_KEY;
  });

  async function makeAccount(overrides: Record<string, unknown> = {}) {
    return ctx.prisma.account.create({
      data: { tenantId: TENANT_A, ownerId: 'user-1', name: 'Nile Logistics', ...overrides } as never,
    });
  }

  async function makeContact(accountId: string, overrides: Record<string, unknown> = {}) {
    return ctx.prisma.contact.create({
      data: {
        tenantId: TENANT_A,
        ownerId: 'user-1',
        accountId,
        firstName: 'Mona',
        lastName: 'Hassan',
        email: 'mona@nilelogistics.example',
        ...overrides,
      } as never,
    });
  }

  it('runs the job, writes the enriched fields and records the change', async () => {
    const account = await makeAccount();
    const contact = await makeContact(account.id);

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/contact/${contact.id}?wait=1`,
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const outcome = JSON.parse(res.payload).data;
    expect(outcome.status).toBe('COMPLETED');
    expect(outcome.provider).toBe('stub');
    expect(Object.keys(outcome.appliedFields).sort()).toEqual(['city', 'country', 'linkedInUrl', 'phone']);

    // The columns actually changed.
    const stored = await ctx.prisma.contact.findUnique({ where: { id: contact.id } });
    expect(stored?.city).toBe('Cairo');
    expect(stored?.country).toBe('Egypt');
    expect(stored?.phone).toBe('+15550100');
    expect(stored?.linkedInUrl).toBe('https://www.linkedin.com/company/nile-logistics');

    // And the job row says what changed, with the values it replaced.
    const job = await ctx.prisma.enrichmentJob.findUnique({ where: { id: outcome.jobId } });
    expect(job?.status).toBe('COMPLETED');
    expect((job?.appliedFields as Record<string, unknown>).city).toBe('Cairo');
    expect((job?.previousValues as Record<string, unknown>).city).toBeNull();

    // Reading the job back through the API shows the same record.
    const read = await ctx.app.inject({ method: 'GET', url: `/api/v1/enrich/jobs/${outcome.jobId}`, headers: admin });
    expect(read.statusCode).toBe(200);
    expect(JSON.parse(read.payload).data.appliedFields.city).toBe('Cairo');

    // The record change was announced with its source, so downstream consumers
    // can tell a vendor value from a typed one.
    const events = ctx.producer.published.filter((e) => e.event?.type === 'contact.updated');
    expect(events).toHaveLength(1);
    expect(events[0]!.event.payload.source).toBe('enrichment');
  });

  it('never overwrites a value a person typed', async () => {
    const account = await makeAccount();
    const contact = await makeContact(account.id, { phone: '+201001234567' });

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/contact/${contact.id}?wait=1`,
      headers: admin,
    });
    const outcome = JSON.parse(res.payload).data;
    expect(outcome.appliedFields.phone).toBeUndefined();
    expect(outcome.skippedFields).toContainEqual({ field: 'phone', reason: 'already-populated' });

    const stored = await ctx.prisma.contact.findUnique({ where: { id: contact.id } });
    expect(stored?.phone).toBe('+201001234567');
  });

  it('refuses to write a field the tenant restricted, and records why', async () => {
    // A tenant config that hides the phone number from a sales rep. The engine
    // writes as a system principal, so it must take the union of every denial:
    // a field anyone may not read or edit is a field enrichment may not fill.
    await ctx.prisma.fieldPermission.create({
      data: {
        tenantId: TENANT_A,
        module: 'contact',
        field: 'phone',
        roleName: 'SALES_REP',
        canRead: false,
        canEdit: false,
      },
    });
    const account = await makeAccount();
    const contact = await makeContact(account.id);

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/contact/${contact.id}?wait=1`,
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const outcome = JSON.parse(res.payload).data;

    expect(outcome.appliedFields.phone).toBeUndefined();
    expect(outcome.skippedFields).toContainEqual({ field: 'phone', reason: 'field-permission' });
    // Everything else still lands: a restricted field does not abort the run.
    expect(outcome.appliedFields.city).toBe('Cairo');

    const stored = await ctx.prisma.contact.findUnique({ where: { id: contact.id } });
    expect(stored?.phone).toBeNull();
    expect(stored?.city).toBe('Cairo');

    const job = await ctx.prisma.enrichmentJob.findUnique({ where: { id: outcome.jobId } });
    expect(job?.skippedFields).toContainEqual({ field: 'phone', reason: 'field-permission' });
    expect((job?.appliedFields as Record<string, unknown>).phone).toBeUndefined();
  });

  it('masks a restricted field on the job read endpoint', async () => {
    await ctx.prisma.fieldPermission.create({
      data: {
        tenantId: TENANT_A,
        module: 'contact',
        field: 'phone',
        roleName: 'SALES_REP',
        canRead: false,
        canEdit: false,
      },
    });
    const account = await makeAccount();
    const contact = await makeContact(account.id);
    // A job from a tenant config that predates the restriction: the values are
    // on the row, so the read path is what has to hide them.
    const job = await ctx.prisma.enrichmentJob.create({
      data: {
        tenantId: TENANT_A,
        entityType: 'CONTACT',
        entityId: contact.id,
        status: 'COMPLETED' as never,
        provider: 'stub',
        appliedFields: { phone: '+15550100', city: 'Cairo' } as never,
        previousValues: { phone: null, city: null } as never,
      },
    });

    const rep = authHeader(ctx.app, {
      roles: ['SALES_REP'],
      permissions: ROLE_PERMISSIONS.SALES_REP,
    });
    const asRep = await ctx.app.inject({ method: 'GET', url: `/api/v1/enrich/jobs/${job.id}`, headers: rep });
    expect(asRep.statusCode).toBe(200);
    const repView = JSON.parse(asRep.payload).data;
    expect(repView.appliedFields.phone).toBeUndefined();
    expect(repView.appliedFields.city).toBe('Cairo');
    expect(repView.maskedFields).toContain('phone');

    // An admin is not restricted, and the record itself is untouched.
    const asAdmin = await ctx.app.inject({ method: 'GET', url: `/api/v1/enrich/jobs/${job.id}`, headers: admin });
    const adminView = JSON.parse(asAdmin.payload).data;
    expect(adminView.appliedFields.phone).toBe('+15550100');
  });

  it('records SKIPPED instead of pretending when no provider is configured', async () => {
    delete process.env.ENRICHMENT_PROVIDER;
    const account = await makeAccount();
    const contact = await makeContact(account.id);

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/contact/${contact.id}?wait=1`,
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const outcome = JSON.parse(res.payload).data;
    expect(outcome.status).toBe('SKIPPED');
    expect(outcome.provider).toBeNull();
    expect(outcome.reason).toContain('no enrichment provider configured');

    const job = await ctx.prisma.enrichmentJob.findUnique({ where: { id: outcome.jobId } });
    expect(job?.status).toBe('SKIPPED');
    expect(job?.errorMessage).toContain('no enrichment provider configured');

    const stored = await ctx.prisma.contact.findUnique({ where: { id: contact.id } });
    expect(stored?.city).toBeNull();
  });

  it('records FAILED when the provider throws, and writes nothing', async () => {
    const account = await makeAccount();
    const contact = await makeContact(account.id);

    const outcome = await enrichContact(ctx.prisma as any, TENANT_A, contact.id, undefined, {
      provider: new StubEnrichmentProvider({ failOn: 'contact' }),
    });
    expect(outcome?.status).toBe('FAILED');
    expect(outcome?.reason).toContain('configured to fail');

    const job = await ctx.prisma.enrichmentJob.findUnique({ where: { id: outcome!.jobId } });
    expect(job?.status).toBe('FAILED');
    expect(job?.errorMessage).toContain('configured to fail');

    const stored = await ctx.prisma.contact.findUnique({ where: { id: contact.id } });
    expect(stored?.city).toBeNull();
  });

  it('enriches an account and keeps the values it replaced', async () => {
    const account = await makeAccount({ industry: null, employeeCount: null, website: null });

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/account/${account.id}?wait=1`,
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const outcome = JSON.parse(res.payload).data;
    expect(outcome.appliedFields.industry).toBe('Software');
    expect(outcome.appliedFields.employeeCount).toBe(120);

    const stored = await ctx.prisma.account.findUnique({ where: { id: account.id } });
    expect(stored?.industry).toBe('Software');
    expect(stored?.employeeCount).toBe(120);
    // The account was seeded with a name, not a domain, so there is no website
    // to write: the job says so instead of inventing one.
    expect(stored?.website).toBeNull();
    expect(outcome.skippedFields).toContainEqual({ field: 'website', reason: 'provider-empty' });

    const job = await ctx.prisma.enrichmentJob.findUnique({ where: { id: outcome.jobId } });
    expect((job?.previousValues as Record<string, unknown>).industry).toBeNull();

    // Seeded with a domain, the website column is filled from it.
    const domainSeeded = await makeAccount({ name: 'acme.example' });
    const second = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/account/${domainSeeded.id}?wait=1`,
      headers: admin,
    });
    expect(JSON.parse(second.payload).data.appliedFields.website).toBe('https://acme.example');
    const storedDomain = await ctx.prisma.account.findUnique({ where: { id: domainSeeded.id } });
    expect(storedDomain?.website).toBe('https://acme.example');
  });

  // NOT AN ISOLATION TEST, despite the name. This proves the service passes the
  // caller's tenantId into the enrichment lookup and refuses a record outside it;
  // it does not prove the database would refuse the read. The harness connects as
  // the schema owner against a `migrate deploy` database, which carries no
  // row-level security policies. Isolation is measured by
  // scripts/verify-tenant-isolation.sh, which connects as a NOBYPASSRLS role with
  // the policies installed. Someone will quote this test's name one day; this is
  // what it actually says.
  it('does not enrich another tenant\'s record', async () => {
    const account = await ctx.prisma.account.create({
      data: { tenantId: TENANT_B, ownerId: 'user-2', name: 'Other Tenant Co' } as never,
    });
    const contact = await ctx.prisma.contact.create({
      data: {
        tenantId: TENANT_B,
        ownerId: 'user-2',
        accountId: account.id,
        firstName: 'Other',
        lastName: 'Tenant',
        email: 'other@example.com',
      } as never,
    });

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/enrich/contact/${contact.id}?wait=1`,
      headers: admin,
    });
    expect(res.statusCode).toBe(404);
    const stored = await ctx.prisma.contact.findUnique({ where: { id: contact.id } });
    expect(stored?.city).toBeNull();
  });
});
