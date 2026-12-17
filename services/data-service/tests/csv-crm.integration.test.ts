import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient as DataClient } from '../../../node_modules/.prisma/data-client/index.js';
import { PrismaClient as CrmClient } from '../../../node_modules/.prisma/crm-client/index.js';
import { createAccountsService } from '../../crm-service/src/services/accounts.service.js';
import { createContactsService } from '../../crm-service/src/services/contacts.service.js';
import { createDealsService } from '../../crm-service/src/services/deals.service.js';
import { createImportService } from '../src/services/import.service.js';

vi.mock('../../crm-service/src/lib/enrichment.engine.js', () => ({
  enrichAccount: vi.fn().mockResolvedValue(undefined), enrichContact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../crm-service/src/lib/data-quality.js', () => ({
  updateDealDataQuality: vi.fn().mockResolvedValue(undefined),
  updateAccountDataQuality: vi.fn().mockResolvedValue(undefined), updateContactDataQuality: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../crm-service/src/lib/field-history.js', () => ({
  recordCreateSnapshot: vi.fn().mockResolvedValue(undefined),
}));

function localQa(raw: string, database: string) {
  const url = new URL(raw);
  const allowed = ['qa_', 'qa_r9_', 'qa_day5_', 'qa_v2_'].map(prefix => '/' + database.replace('qa_', prefix));
  if (!['postgresql:', 'postgres:'].includes(url.protocol)
      || url.hostname !== '127.0.0.1' || url.port !== '55381' || !allowed.includes(url.pathname)
      || [...url.searchParams.keys()].some(key => !['schema', 'connection_limit'].includes(key))) {
    throw new Error('Only the isolated local QA database on 127.0.0.1:55381 is allowed.');
  }
  return raw;
}

const { QA_CRM_DATABASE_URL, QA_DATA_DATABASE_URL } = process.env;
describe.skipIf(!QA_CRM_DATABASE_URL || !QA_DATA_DATABASE_URL)('CRM migration on isolated QA databases', () => {
  it('persists mapped accounts, contacts and deals, isolates other tenants and retries only rejected rows', async () => {
    const crmUrl = localQa(QA_CRM_DATABASE_URL!, 'qa_crm');
    const dataUrl = localQa(QA_DATA_DATABASE_URL!, 'qa_data');
    const crm = new CrmClient({ datasources: { db: { url: crmUrl } } });
    const data = new DataClient({ datasources: { db: { url: dataUrl } } });
    const tenant = 'qa-' + randomUUID();
    const other = 'qa-' + randomUUID();
    const owner = 'c' + randomUUID().replaceAll('-', '').slice(0, 24);
    const events = { publish: vi.fn().mockResolvedValue(undefined) };
    const accounts = createAccountsService(crm as never, events as never);
    const contacts = createContactsService(crm as never, events as never);
    const service = createImportService(data);
    const deals = createDealsService(crm as never, events as never);
    const keys = new Set<string>();
    const token = 'Bearer local-qa-only';
    // The CRM transport is an in-memory bridge. No HTTP or queue traffic.
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe(token);
      expect(headers.get('x-tenant-id')).toBe(tenant);
      const key = headers.get('idempotency-key');
      expect(key).toMatch(/^csv-/);
      keys.add(key!);
      const input = JSON.parse(String(init.body));
      const record = url.endsWith('/api/v1/accounts')
        ? await accounts.createAccount(tenant, input)
        : url.endsWith('/api/v1/deals') ? await deals.createDeal(tenant, input) : await contacts.createContact(tenant, input);
      return Response.json({ success: true, data: record }, { status: 201 });
    }));

    async function run(module: string, csv: string, mapping: Record<string, string>) {
      const job = await service.createJob(tenant, module, 'test.csv', owner, mapping);
      await service.processJob(job.id, Buffer.from(csv), undefined, token);
      expect(await service.getJob(other, job.id)).toBeNull();
      return service.getJob(tenant, job.id);
    }
    try {
      const mapping = { Company: 'name', Sector: 'industry' };
      const partial = await run('accounts', 'Company,Sector\n"Nile, Inc.",Retail\n,Transport', mapping);
      expect(partial).toMatchObject({ status: 'COMPLETED', imported: 1, failed: 1, totalRows: 2 });
      expect(partial?.errors).toMatchObject([{ row: 3 }]);
      const company = await crm.account.findFirstOrThrow({ where: { tenantId: tenant, name: 'Nile, Inc.' } });
      expect(company).toMatchObject({ industry: 'Retail', ownerId: owner });
      expect(await run('accounts', 'Company,Sector\nAtlas,Transport', mapping)).toMatchObject({ imported: 1, failed: 0 });
      expect(await crm.account.count({ where: { tenantId: tenant } })).toBe(2);
      const foreign = await crm.account.create({ data: { tenantId: other, ownerId: owner, name: 'Other' } });
      const contactMap = { First: 'firstName', Last: 'lastName', Company: 'accountId' };
      const csv = 'First,Last,Company\nSalma,Ali,' + company.id + '\nOther,Owner,' + foreign.id;
      expect(await run('contacts', csv, contactMap)).toMatchObject({ imported: 1, failed: 1 });
      const stored = await crm.contact.findMany({ where: { tenantId: tenant } });
      expect(stored).toMatchObject([{ accountId: company.id, firstName: 'Salma', lastName: 'Ali', ownerId: owner }]);
      expect(keys.size).toBe(4);
      expect(events.publish).toHaveBeenCalledTimes(3);
      const pipeline = await crm.pipeline.create({ data: { tenantId: tenant, name: 'Sales', isDefault: true } });
      const stage = await crm.stage.create({ data: { tenantId: tenant, pipelineId: pipeline.id, name: 'Discovery', order: 1 } });
      const suffix = ',' + pipeline.id + ',' + stage.id + ',1499.99,USD';
      const dealsCsv = 'Name,Company,Pipeline,Stage,Value,Currency\r\n"Service, renewal",' + company.id + suffix +
        '\r\nWrong tenant,' + foreign.id + suffix;
      const result = await run('deals', dealsCsv, {
        Name: 'name', Company: 'accountId', Pipeline: 'pipelineId', Stage: 'stageId', Value: 'amount', Currency: 'currency',
      });
      expect(result).toMatchObject({ imported: 1, failed: 1, errors: [{ row: 3 }] });
      const sale = await crm.deal.findFirstOrThrow({ where: { tenantId: tenant } });
      expect(sale.accountId).toBe(company.id);
      expect(sale.name).toBe('Service, renewal');
      expect(sale.amount.toFixed(2)).toBe('1499.99');
    } finally {
      vi.unstubAllGlobals();
      try {
        await data.importJob.deleteMany({ where: { tenantId: tenant } });
        await crm.deal.deleteMany({ where: { tenantId: tenant } });
        await crm.stage.deleteMany({ where: { tenantId: tenant } });
        await crm.pipeline.deleteMany({ where: { tenantId: tenant } });
        await crm.contact.deleteMany({ where: { tenantId: tenant } });
        await crm.account.deleteMany({ where: { tenantId: { in: [tenant, other] } } });
      } finally {
        await Promise.all([crm.$disconnect(), data.$disconnect()]);
      }
    }
  }, 30000);
});
