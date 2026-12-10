/**
 * Harness for the CSV import end-to-end suite.
 *
 * It mounts the *real* import routes from `services/data-service` on a real
 * Fastify instance and drives them over HTTP with `app.inject`, so the test
 * exercises the same path a user hits: multipart-free JSON POST of a base64
 * CSV, the job record, the row validation, and the `*.created` events the
 * import publishes for downstream services to persist.
 *
 * Only the persistence and the message broker are faked. Everything between
 * them (routing, validation, mapping, transforms, row error reporting) is the
 * production code.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { registerImportRoutes } from '../../../services/data-service/src/routes/import.routes.js';

export interface PublishedEvent {
  topic: string;
  message: {
    type: string;
    tenantId: string;
    payload: Record<string, unknown>;
  };
}

export interface ImportJobRow {
  id: string;
  tenantId: string;
  module: string;
  fileName: string;
  createdBy: string;
  fieldMap: Record<string, string>;
  status: string;
  totalRows: number;
  imported: number;
  failed: number;
  errors: Array<{ row: number; error: string }> | null;
  completedAt: Date | null;
  createdAt: Date;
}

/**
 * Minimal stateful stand-in for the `importJob` Prisma model. State is real:
 * updates merge, and reads see earlier writes, so the assertions are about
 * behaviour rather than about which mock was called.
 */
function createImportJobStore() {
  const rows = new Map<string, ImportJobRow>();
  let seq = 0;

  const nextId = () => {
    seq += 1;
    // Prisma cuids are 25 chars starting with 'c'; the route's param schema
    // validates that shape, so generate something that passes it.
    return `c${String(seq).padStart(24, '0')}`;
  };

  const clone = (row: ImportJobRow): ImportJobRow => ({
    ...row,
    fieldMap: { ...row.fieldMap },
    errors: row.errors ? row.errors.map((e) => ({ ...e })) : null,
  });

  return {
    rows,
    importJob: {
      create: async ({ data }: { data: Partial<ImportJobRow> }) => {
        const row: ImportJobRow = {
          id: nextId(),
          tenantId: data.tenantId ?? '',
          module: data.module ?? '',
          fileName: data.fileName ?? '',
          createdBy: data.createdBy ?? '',
          fieldMap: (data.fieldMap as Record<string, string>) ?? {},
          status: data.status ?? 'PENDING',
          totalRows: 0,
          imported: 0,
          failed: 0,
          errors: null,
          completedAt: null,
          createdAt: new Date(),
        };
        rows.set(row.id, row);
        return clone(row);
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<ImportJobRow> }) => {
        const row = rows.get(where.id);
        if (!row) throw new Error(`importJob.update: no row ${where.id}`);
        Object.assign(row, data);
        return clone(row);
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = rows.get(where.id);
        return row ? clone(row) : null;
      },
      findFirst: async ({ where }: { where: { id?: string; tenantId?: string } }) => {
        for (const row of rows.values()) {
          if (where.id && row.id !== where.id) continue;
          if (where.tenantId && row.tenantId !== where.tenantId) continue;
          return clone(row);
        }
        return null;
      },
      findMany: async ({ where }: { where: { tenantId?: string; module?: string } }) => {
        return [...rows.values()]
          .filter((r) => (where.tenantId ? r.tenantId === where.tenantId : true))
          .filter((r) => (where.module ? r.module === where.module : true))
          .map(clone);
      },
      count: async () => rows.size,
    },
    mappingTemplate: {
      findFirst: async () => null,
    },
    $transaction: async (fn: unknown) =>
      typeof fn === 'function' ? (fn as (tx: unknown) => unknown)(undefined) : fn,
    $disconnect: async () => undefined,
  };
}

export interface ImportHarness {
  app: FastifyInstance;
  published: PublishedEvent[];
  jobs: Map<string, ImportJobRow>;
  close: () => Promise<void>;
}

/**
 * Build the app under test. `permissions` defaults to a full-access admin so
 * the request passes `requirePermission(DATA.IMPORT)` the way a real signed-in
 * org admin does.
 */
export async function createImportHarness(): Promise<ImportHarness> {
  const store = createImportJobStore();
  const published: PublishedEvent[] = [];

  const producer = {
    publish: async (topic: string, message: PublishedEvent['message']) => {
      published.push({ topic, message });
    },
    disconnect: async () => undefined,
  };

  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: Record<string, unknown> }).user = {
      tenantId: 'ten_e2e_import',
      sub: 'usr_e2e_admin',
      userId: 'usr_e2e_admin',
      email: 'admin@e2e.test',
      roles: ['ADMIN'],
      permissions: ['*'],
    };
  });

  await registerImportRoutes(app as never, store as never, producer as never);
  await app.ready();

  return {
    app,
    published,
    jobs: store.rows,
    close: async () => {
      await app.close();
    },
  };
}

/** Encode a CSV string the way the browser client does before POSTing. */
export function csvToBase64(csv: string): string {
  return Buffer.from(csv, 'utf8').toString('base64');
}
