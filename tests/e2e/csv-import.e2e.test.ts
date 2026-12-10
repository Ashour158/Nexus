/**
 * End-to-end: a customer imports their existing contacts and accounts from CSV
 * and the records are readable back out of the CRM.
 *
 * The acceptance criterion is records, not events. An import that reports
 * "2 imported" while publishing two `contact.created` events that nothing
 * consumes creates nothing, so the assertions below read the data back through
 * the CRM's own read path (`GET /api/v1/contacts`, `GET /api/v1/accounts`).
 *
 * Today that read-back fails: data-service publishes `contact.created` /
 * `account.created` and crm-service has no consumer for either, so the import
 * reports success and no record exists. The failing test is the point - it is
 * the regression that has to be green before launch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createRequire } from 'node:module';

// Authorization plumbing is not the contract under test here; these two helpers
// would otherwise reach for a live sharing service. Everything else runs.
vi.mock('../../services/crm-service/src/lib/access-context.js', () => ({
  buildReadAccessContext: async () => ({ unrestricted: true }),
}));
vi.mock('../../services/crm-service/src/lib/sharing.js', () => ({
  canAccessRecord: async () => true,
  // Signature is (prisma, tenantId, jwt, module, records). Returning the 4th
  // argument here returned the module name, so the list came back with the
  // string 'contact' where the rows belong - a harness bug that read exactly
  // like a product defect.
  filterReadableRecords: async (
    _prisma: unknown,
    _tenantId: string,
    _jwt: unknown,
    _module: string,
    records: unknown[]
  ) => records,
  isSharingConfigured: async () => false,
}));

import { registerImportRoutes } from '../../services/data-service/src/routes/import.routes.js';
import { registerContactsRoutes } from '../../services/crm-service/src/routes/contacts.routes.js';
import { registerAccountsRoutes } from '../../services/crm-service/src/routes/accounts.routes.js';
import { registerCoreLoopRoutes } from '../../services/crm-service/src/routes/core-loop.routes.js';

const require = createRequire(import.meta.url);
void require;

const TENANT = 'ten_e2e_import';

const CONTACTS_CSV = [
  'First Name,Last Name,Email,Phone',
  'Ada,Lovelace,ada@example.com,+1 555 0100',
  'Grace,Hopper,grace@example.com,+1 555 0101',
  'Bad,Row,not-an-email,+1 555 0102',
].join('\n');

const ACCOUNTS_CSV = [
  'Company,Website,Industry',
  'Analytical Engines,https://analytical.example,Manufacturing',
  'Compilers Inc,https://compilers.example,Software',
].join('\n');

interface Row {
  id: string;
  tenantId: string;
  [key: string]: unknown;
}

/**
 * A small stateful store shared by every service in this app, standing in for
 * the databases. State is real: a write is visible to a later read, which is
 * what makes a read-back assertion meaningful.
 */
function createStore() {
  const tables: Record<string, Row[]> = {
    importJob: [],
    contact: [],
    account: [],
    deal: [],
    activity: [],
    fieldChange: [],
    pipeline: [],
    stage: [],
  };
  let seq = 0;
  const nextId = () => `c${String(++seq).padStart(24, '0')}`;

  const matches = (row: Row, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const w = v as Record<string, unknown>;
        if ('equals' in w) return row[k] === w.equals;
        if ('in' in w) return (w.in as unknown[]).includes(row[k]);
        if ('contains' in w) return String(row[k] ?? '').toLowerCase().includes(String(w.contains).toLowerCase());
        return true;
      }
      return row[k] === v;
    });

  function model(name: string) {
    return {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row: Row = {
          id: (data.id as string) ?? nextId(),
          tenantId: (data.tenantId as string) ?? '',
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        tables[name].push(row);
        return { ...row };
      },
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const d of data) {
          tables[name].push({ id: nextId(), tenantId: '', createdAt: new Date(), updatedAt: new Date(), ...d } as Row);
        }
        return { count: data.length };
      },
      update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = tables[name].find((r) => matches(r, where));
        if (!row) throw new Error(`${name}.update: no row for ${JSON.stringify(where)}`);
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
      updateMany: async ({ where, data }: { where?: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = tables[name].filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        (tables[name].find((r) => matches(r, where)) as Row | undefined) ?? null,
      findFirst: async ({ where, orderBy }: { where?: Record<string, unknown>; orderBy?: unknown }) => {
        void orderBy;
        return (tables[name].find((r) => matches(r, where)) as Row | undefined) ?? null;
      },
      findFirstOrThrow: async ({ where }: { where?: Record<string, unknown> }) => {
        const row = tables[name].find((r) => matches(r, where));
        if (!row) throw new Error(`${name}.findFirstOrThrow: not found`);
        return row;
      },
      findMany: async ({ where, skip, take }: { where?: Record<string, unknown>; skip?: number; take?: number } = {}) => {
        let rows = tables[name].filter((r) => matches(r, where));
        if (skip) rows = rows.slice(skip);
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => ({ ...r }));
      },
      count: async ({ where }: { where?: Record<string, unknown> } = {}) =>
        tables[name].filter((r) => matches(r, where)).length,
      delete: async ({ where }: { where: Record<string, unknown> }) => {
        const i = tables[name].findIndex((r) => matches(r, where));
        if (i >= 0) tables[name].splice(i, 1);
        return {};
      },
      deleteMany: async ({ where }: { where?: Record<string, unknown> } = {}) => {
        const keep = tables[name].filter((r) => !matches(r, where));
        const removed = tables[name].length - keep.length;
        tables[name].length = 0;
        tables[name].push(...keep);
        return { count: removed };
      },
    };
  }

  const prisma = new Proxy(
    {
      $transaction: async (fn: unknown) =>
        typeof fn === 'function' ? (fn as (tx: unknown) => unknown)(prisma) : fn,
      $queryRaw: async () => [],
      $executeRaw: async () => 0,
      $executeRawUnsafe: async () => 0,
      $disconnect: async () => undefined,
      $connect: async () => undefined,
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        if (!tables[prop]) tables[prop] = [];
        const m = model(prop);
        target[prop] = m;
        return m;
      },
    }
  ) as never;

  return { prisma, tables };
}

function createRecordingProducer() {
  const published: Array<{ topic: string; message: Record<string, unknown> }> = [];
  return {
    published,
    producer: {
      publish: async (topic: string, message: Record<string, unknown>) => {
        published.push({ topic, message });
      },
      disconnect: async () => undefined,
    },
  };
}

interface Harness {
  app: FastifyInstance;
  published: Array<{ topic: string; message: Record<string, unknown> }>;
  tables: Record<string, Row[]>;
  close: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const { prisma, tables } = createStore();
  const { published, producer } = createRecordingProducer();

  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: Record<string, unknown> }).user = {
      tenantId: TENANT,
      sub: 'usr_e2e_admin',
      userId: 'usr_e2e_admin',
      email: 'admin@e2e.test',
      roles: ['ADMIN'],
      permissions: ['*'],
    };
  });

  await registerImportRoutes(app as never, prisma, producer as never);
  await registerContactsRoutes(app as never, prisma, producer as never);
  await registerAccountsRoutes(app as never, prisma, producer as never);
  await registerCoreLoopRoutes(app as never, prisma, producer as never);
  await app.ready();

  return { app, published, tables, close: async () => { await app.close(); } };
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

async function waitForJob(harness: Harness, jobId: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = harness.tables.importJob.find((r) => r.id === jobId);
    if (row && (row.status === 'COMPLETED' || row.status === 'FAILED')) return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`import job ${jobId} did not settle within ${timeoutMs}ms`);
}

describe('e2e: CSV import', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('counts every row and isolates the bad one with its spreadsheet row number', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/contacts',
      payload: {
        fileName: 'contacts.csv',
        csvBase64: b64(CONTACTS_CSV),
        fieldMap: { 'First Name': 'firstName', 'Last Name': 'lastName', Email: 'email', Phone: 'phone' },
      },
    });

    expect(res.statusCode).toBe(202);
    const jobId = JSON.parse(res.payload).data.id as string;
    const job = await waitForJob(harness, jobId);

    expect(job.status).toBe('COMPLETED');
    expect(job.totalRows).toBe(3);
    expect(job.imported).toBe(2);
    expect(job.failed).toBe(1);
    const errors = job.errors as Array<{ row: number; error: string }>;
    expect(errors).toHaveLength(1);
    expect(errors[0].row).toBe(4);
  });

  it('the imported contacts are readable through the CRM contacts read path', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/contacts',
      payload: {
        fileName: 'contacts.csv',
        csvBase64: b64(CONTACTS_CSV),
        fieldMap: { 'First Name': 'firstName', 'Last Name': 'lastName', Email: 'email', Phone: 'phone' },
      },
    });
    const jobId = JSON.parse(created.payload).data.id as string;
    const job = await waitForJob(harness, jobId);
    expect(job.imported).toBe(2);

    const list = await harness.app.inject({ method: 'GET', url: '/api/v1/contacts?limit=50' });
    expect(list.statusCode).toBe(200);
    const body = JSON.parse(list.payload);
    const rows = (Array.isArray(body.data) ? body.data : Array.isArray(body.data?.data) ? body.data.data : Array.isArray(body.data?.items) ? body.data.items : []) as Array<{ email?: string }>;

    // The gap this test exists to close: the import reports 2 imported and
    // publishes contact.created, but no consumer persists them, so the CRM
    // read path returns nothing.
    expect(
      rows.map((r) => r.email),
      `import job ${jobId} reported imported=${String(job.imported)} but the CRM contacts read path returned ${rows.length} records`
    ).toEqual(['ada@example.com', 'grace@example.com']);
  });

  it('the imported accounts are readable through the CRM accounts read path', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/accounts',
      payload: {
        fileName: 'accounts.csv',
        csvBase64: b64(ACCOUNTS_CSV),
        fieldMap: { Company: 'name', Website: 'website', Industry: 'industry' },
      },
    });
    const jobId = JSON.parse(created.payload).data.id as string;
    const job = await waitForJob(harness, jobId);
    expect(job.imported).toBe(2);

    const list = await harness.app.inject({ method: 'GET', url: '/api/v1/accounts?limit=50' });
    expect(list.statusCode).toBe(200);
    const body = JSON.parse(list.payload);
    const rows = (Array.isArray(body.data) ? body.data : Array.isArray(body.data?.data) ? body.data.data : Array.isArray(body.data?.items) ? body.data.items : []) as Array<{ name?: string }>;
    expect(
      rows.map((r) => r.name),
      `import job ${jobId} reported imported=${String(job.imported)} but the CRM accounts read path returned ${rows.length} records`
    ).toEqual(['Analytical Engines', 'Compilers Inc']);
  });

  it('an import of any other module also creates records it can be read back for', async () => {
    // The generic import path is reachable for any module name: an unknown
    // module falls back to a permissive config, so it accepts the file and
    // reports rows imported. Deals are the case that matters here, because
    // deals are the records the pipeline board reads.
    const dealsCsv = [
      'Name,Amount,Stage',
      'Acme renewal,42000,Discovery',
      'Globex new logo,18000,Proposal',
    ].join('\n');

    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/deals',
      payload: {
        fileName: 'deals.csv',
        csvBase64: b64(dealsCsv),
        fieldMap: { Name: 'name', Amount: 'amount', Stage: 'stage' },
      },
    });
    expect(created.statusCode).toBe(202);
    const jobId = JSON.parse(created.payload).data.id as string;
    const job = await waitForJob(harness, jobId);

    // Whatever the module reports, the records have to exist.
    const deals = harness.tables.deal;
    expect(
      deals.map((d) => d.name),
      `import job ${jobId} reported imported=${String(job.imported)} but the deal store holds ${deals.length} deals`
    ).toEqual(['Acme renewal', 'Globex new logo']);
  });
});

describe('e2e: the CRM core-loop write paths', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('POST /contacts/bulk creates contacts the CRM read path returns', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/contacts/bulk',
      payload: {
        contacts: [
          { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
          { firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' },
        ],
      },
    });
    expect([200, 201]).toContain(res.statusCode);

    const list = await harness.app.inject({ method: 'GET', url: '/api/v1/contacts?limit=50' });
    expect(list.statusCode).toBe(200);
    const body = JSON.parse(list.payload);
    const rows = (Array.isArray(body.data) ? body.data : Array.isArray(body.data?.data) ? body.data.data : []) as Array<{ email?: string }>;
    expect(
      rows.map((r) => r.email).sort(),
      `POST /contacts/bulk replied ${res.statusCode} but the CRM contacts read path returned ${rows.length} records`
    ).toEqual(['ada@example.com', 'grace@example.com']);
  });

  it('POST /accounts/bulk creates accounts the CRM read path returns', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/accounts/bulk',
      // /accounts/bulk validates against BulkContactsBodySchema, so the rows
      // travel under `contacts` on the accounts endpoint too.
      payload: {
        contacts: [
          { name: 'Analytical Engines', website: 'https://analytical.example' },
          { name: 'Compilers Inc', website: 'https://compilers.example' },
        ],
      },
    });
    expect([200, 201]).toContain(res.statusCode);

    const list = await harness.app.inject({ method: 'GET', url: '/api/v1/accounts?limit=50' });
    expect(list.statusCode).toBe(200);
    const body = JSON.parse(list.payload);
    const rows = (Array.isArray(body.data) ? body.data : Array.isArray(body.data?.data) ? body.data.data : []) as Array<{ name?: string }>;
    expect(
      rows.map((r) => r.name).sort(),
      `POST /accounts/bulk replied ${res.statusCode} but the CRM accounts read path returned ${rows.length} records`
    ).toEqual(['Analytical Engines', 'Compilers Inc']);
  });

  it('POST /deals/import creates deals that are readable back', async () => {
    // A pipeline and a stage have to exist for an imported deal to land in one.
    harness.tables.pipeline.push({
      id: 'cpipeline0000000000000001', tenantId: TENANT, name: 'Sales', isDefault: true, createdAt: new Date(),
    });
    harness.tables.stage.push({
      id: 'cstage000000000000000001', tenantId: TENANT, pipelineId: 'cpipeline0000000000000001',
      name: 'Discovery', order: 1, probability: 10, createdAt: new Date(),
    });

    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/deals/import',
      payload: {
        rows: [
          { name: 'Acme renewal', amount: 42000 },
          { name: 'Globex new logo', amount: 18000 },
        ],
      },
    });
    expect([200, 201]).toContain(res.statusCode);

    const deals = harness.tables.deal;
    expect(
      deals.map((d) => d.name).sort(),
      `POST /deals/import replied ${res.statusCode} but the deal store holds ${deals.length} deals`
    ).toEqual(['Acme renewal', 'Globex new logo']);
  });
});
