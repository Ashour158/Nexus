import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient as CrmClient } from '../../../node_modules/.prisma/crm-client/index.js';
import { PrismaClient as DataClient } from '../../../node_modules/.prisma/data-client/index.js';
import {
  mappingError, readCsv, reconcileImport, rejectedCsv, selectedImportRows, starterCsv, starters, suggestTarget,
  uploadCsv, type EntityType, type ImportJob,
} from '../../../apps/web/src/lib/migration.js';
import { readWorkbook, writeWorkbook } from '../../../apps/web/src/components/import/workbook.js';
import { createAccountsService } from '../../crm-service/src/services/accounts.service.js';
import { createActivitiesService } from '../../crm-service/src/services/activities.service.js';
import { createContactsService } from '../../crm-service/src/services/contacts.service.js';
import { createDealsService } from '../../crm-service/src/services/deals.service.js';
import { createLeadsService } from '../../crm-service/src/services/leads.service.js';
import { CRM_IMPORT_MODULES } from '../src/lib/import-modules.js';
import { createImportService } from '../src/services/import.service.js';
import { previewCrm } from '../src/services/import-preview.js';

vi.mock('../../crm-service/src/lib/enrichment.engine.js', () => ({
  enrichAccount: vi.fn().mockResolvedValue(undefined), enrichContact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../crm-service/src/lib/data-quality.js', () => ({
  updateDealDataQuality: vi.fn().mockResolvedValue(undefined), updateAccountDataQuality: vi.fn().mockResolvedValue(undefined),
  updateContactDataQuality: vi.fn().mockResolvedValue(undefined), updateLeadDataQuality: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../crm-service/src/lib/field-history.js', () => ({
  recordCreateSnapshot: vi.fn().mockResolvedValue(undefined), recordFieldChanges: vi.fn().mockResolvedValue(undefined),
}));

const paired = !!process.env.QA_CRM_DATABASE_URL && !!process.env.QA_DATA_DATABASE_URL;
const crmUrl = paired ? process.env.QA_CRM_DATABASE_URL : process.env.NEXUS_TEST_IMPORT_CRM_DATABASE_URL;
const dataUrl = paired ? process.env.QA_DATA_DATABASE_URL : process.env.NEXUS_TEST_DATA_DATABASE_URL;
function local(raw: string, database: string) {
  const url = new URL(raw);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/' + database || url.search ||
      !['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Use the isolated CRM import suite.');
  return raw;
}

const invalidCell = {
  accounts: ['website', 'invalid'], contacts: ['email', 'bad'], leads: ['email', 'bad'],
  deals: ['amount', '1.001'], tasks: ['dueDate', '2027-02-29'], activities: ['type', 'EMAIL'],
} as const;
const mapping = (module: EntityType, headers: string[]) => {
  const map = Object.fromEntries(headers.map(h => [h, suggestTarget(module, h)]).filter(([, field]) => field));
  expect(mappingError(module, Object.values(map))).toBe('');
  expect(map.externalId).toBe('externalId');
  return map;
};

describe.skipIf(!crmUrl || !dataUrl)('CRM import with two isolated PostgreSQL databases', () => {
  it.each(CRM_IMPORT_MODULES)('maps %s templates, holds errors, repairs only rejects and blocks replay', async module => {
    const crm = new CrmClient({ datasources: { db: { url: local(crmUrl!, paired ? 'qa_crm' : 'qa_commercial_crm') } } });
    const db = new DataClient({ datasources: { db: { url: local(dataUrl!, paired ? 'qa_data' : 'nexus_suite_data_service') } } });
    const tenantId = randomUUID();
    const createdBy = 'c' + randomUUID().replaceAll('-', '').slice(0, 24);
    const auth = 'Bearer isolated-import';
    const job = { tenantId, module, createdBy };
    const service = createImportService(db);
    const events = { publish: vi.fn().mockResolvedValue(undefined) } as never;
    const route = module === 'tasks' ? 'activities' : module;
    const where = { tenantId };
    const records = () => {
      if (module === 'accounts') return crm.account.findMany({ where });
      if (module === 'leads') return crm.lead.findMany({ where });
      if (module === 'contacts') return crm.contact.findMany({ where });
      if (module === 'deals') return crm.deal.findMany({ where });
      return crm.activity.findMany({ where });
    };
    let posted = 0;
    try {
      // Bridge the importer to the owning CRM services without any HTTP or broker traffic.
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe(auth);
        expect(headers.get('x-tenant-id')).toBe(tenantId);
        const [resource, id] = new URL(url).pathname.split('/api/v1/')[1]!.split('/');
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (!init.method || init.method === 'GET') {
          if (resource === 'pipelines') return ok(await crm.pipeline.findMany({ where, include: { stages: true } }));
          if (resource === 'accounts' && id) return ok(await crm.account.findFirstOrThrow({ where: { tenantId, id } }));
          expect(resource).toBe(route);
          const all = await records();
          return ok(id ? all.find(row => row.id === id) : { data: all, totalPages: 1 });
        }
        expect(init.method).toBe('POST');
        expect(resource).toBe(route);
        const input = JSON.parse(String(init.body));
        expect(input.ownerId).toBe(createdBy);
        const key = headers.get('idempotency-key')!;
        expect(key).toMatch(/^csv-/);
        posted++;
        if (module === 'accounts') return ok(await createAccountsService(crm as never, events).createAccount(tenantId, input));
        if (module === 'leads') return ok(await createLeadsService(crm as never, events).createLead(tenantId, input));
        if (module === 'contacts') return ok(await createContactsService(crm as never, events).createContact(tenantId, input));
        if (module === 'deals') return ok(await createDealsService(crm as never, events).createDeal(tenantId, input));
        return ok(await createActivitiesService(crm as never, events).createActivity(tenantId, input, key, createdBy));
      });
      const account = module !== 'accounts' && module !== 'leads' ?
        await crm.account.create({ data: { tenantId, ownerId: createdBy, name: 'Sample company' } }) : undefined;
      if (module === 'deals') {
        const pipeline = await crm.pipeline.create({ data: { tenantId, name: 'Import', isDefault: true } });
        await crm.stage.create({ data: { tenantId, pipelineId: pipeline.id, name: 'New', order: 1 } });
      }
      const starter = readCsv(starterCsv(module, starters[0]!));
      const [headers, example] = await readWorkbook(writeWorkbook([starter.headers, ...starter.rows]));
      const map = mapping(module, headers!);
      const good = example!.map(value => value === 'REPLACE_WITH_ACCOUNT_ID' ? account!.id :
        value === 'REPLACE_WITH_EXTERNAL_ID' ? 'source:001' : value);
      const [field, bad] = invalidCell[module];
      const invalid = [...good];
      invalid[headers!.indexOf(field)] = bad;
      const preview = (csv: string) => previewCrm(job, auth, Buffer.from(csv), map, undefined, db);
      const run = async (file: ReturnType<typeof readCsv>) => {
        const queued = await service.createJob(tenantId, module, 'test.csv', createdBy, mapping(module, file.headers));
        const result = await service.processJob(queued.id, Buffer.from(uploadCsv(file)), undefined, auth);
        return result as unknown as ImportJob;
      };
      const file = { headers: headers!, rows: [invalid, good, good] };
      const plan = await preview(uploadCsv(file));
      expect(plan.invalid?.map(issue => issue.row)).toEqual([2, 4]);
      expect(plan.invalid?.[1].error).toMatch(/repeats row 3/);
      expect(plan.duplicates).toEqual([]);
      expect(posted).toBe(0);
      const selected = selectedImportRows(file, new Set([2, 4]));
      const result = await run(selected);
      expect(result, JSON.stringify(result.errors)).toMatchObject({ imported: 1, failed: 0 });
      const report = reconcileImport(result, selected, plan.invalid!);
      expect(report).toMatchObject({ imported: 1, failed: 2, totalRows: 3 });
      const retry = readCsv(rejectedCsv(file, report)!);
      expect(retry.rows.map(row => row.at(-2))).toEqual(['2', '4']);
      // Row 4 was an exact repeat. Repair only the first row with a distinct source ID.
      retry.rows = [retry.rows[0]!];
      const replacement = readCsv(starterCsv(module, starters[1]!)).rows[0]!;
      replacement.forEach((cell, i) => {
        retry.rows[0]![i] = cell === 'REPLACE_WITH_ACCOUNT_ID' ? account!.id :
          cell === 'REPLACE_WITH_EXTERNAL_ID' ? 'source:002' : cell.replace('buyer@', 'buyer2@').replace('0012345678', '0012345679');
      });
      expect((await preview(uploadCsv(retry))).invalid ?? []).toEqual([]);
      const repaired = await run(retry);
      expect(repaired, JSON.stringify(repaired.errors)).toMatchObject({ imported: 1, failed: 0 });
      const both = { headers: headers!, rows: [good, retry.rows[0]!.slice(0, headers!.length)] };
      const replay = await preview(uploadCsv(both));
      expect(replay.duplicates.map(d => d.row)).toEqual([2, 3]);
      expect(replay.invalid ?? []).toEqual([]);
      expect(replay.changes?.map(change => change.review?.fields)).toEqual([[], []]);
      expect(await run(both)).toMatchObject({ status: 'FAILED', imported: 0, failed: 2 });
      expect(posted).toBe(2);
      const saved = await records();
      expect(saved).toHaveLength(2);
      expect(saved.every(row => row.tenantId === tenantId && row.ownerId === createdBy)).toBe(true);
      if (account) expect(saved).toMatchObject([{ accountId: account.id }, { accountId: account.id }]);
      if (route === 'activities') expect(saved.every(row => 'type' in row && row.type === (module === 'tasks' ? 'TASK' : 'CALL'))).toBe(true);
      expect(await db.crmImportIdentity.count({ where: { tenantId, recordId: { in: saved.map(row => row.id) } } })).toBe(2);
      expect(await db.fieldAuditLog.count({ where: { tenantId, fieldName: 'import.finished' } })).toBe(3);
    } finally {
      try {
        await db.crmImportIdentity.deleteMany({ where });
        await db.fieldAuditLog.deleteMany({ where });
        await db.importJob.deleteMany({ where });
        await crm.idempotencyKey.deleteMany({ where });
        await crm.activity.deleteMany({ where });
        await crm.deal.deleteMany({ where });
        await crm.stage.deleteMany({ where });
        await crm.pipeline.deleteMany({ where });
        await crm.contact.deleteMany({ where });
        await crm.lead.deleteMany({ where });
        await crm.account.deleteMany({ where });
        // Activity deletion also produces a reminder cancellation in the test DB.
        await crm.outboxMessage.deleteMany({ where });
      } finally {
        vi.unstubAllGlobals();
        await Promise.all([crm.$disconnect(), db.$disconnect()]);
      }
    }
  }, 30000);
});
