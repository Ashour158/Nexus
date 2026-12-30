/**
 * Shared in-process harness for the e2e suites.
 *
 * A stateful store stands in for the databases: a write is visible to a later
 * read, which is what makes a read-back assertion mean anything. Everything
 * between the store and the assertions - routing, validation, permissions,
 * services - is the production code.
 */
export interface Row {
  id: string;
  tenantId: string;
  [key: string]: unknown;
}

/**
 * A small stateful store shared by every service in the app, standing in for
 * the databases. A write is visible to a later read, which is what makes a
 * read-back assertion mean anything.
 */
export function createStore() {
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

  const matches = (row: Row, where: Record<string, unknown> = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'AND' || k === 'OR') {
        const clauses = Array.isArray(v) ? v : [v];
        const test = (clause: Record<string, unknown>) => matches(row, clause);
        return k === 'AND' ? clauses.every(test) : clauses.some(test);
      }
      // Prisma treats a missing column and an explicit null the same way for
      // filters like `{ deletedAt: null }`; so must this store, or every
      // soft-delete-scoped read comes back empty for a harness reason and
      // reads like a product bug.
      if (v === null) return row[k] === null || row[k] === undefined;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const w = v as Record<string, unknown>;
        if ('equals' in w) return row[k] === w.equals;
        if ('in' in w) return (w.in as unknown[]).includes(row[k]);
        if ('contains' in w) {
          return String(row[k] ?? '').toLowerCase().includes(String(w.contains).toLowerCase());
        }
        return true;
      }
      return row[k] === v;
    });

  /**
   * Minimal relation loading: Prisma's `include` is what the auth flow uses to
   * read a user with its roles. Without this, `user.userRoles` is undefined and
   * the register/login path throws on a relation the real database would have
   * returned.
   */
  function hydrate(name: string, row: Row, include?: Record<string, unknown>): Row {
    if (!include) return row;
    const out: Row = { ...row };
    for (const key of Object.keys(include)) {
      // Prisma's relation name is plural ('userRoles') while the model is
      // singular ('userRole'), so resolve the table under either spelling.
      const tableName = tables[key] ? key : tables[key.replace(/s$/, '')] ? key.replace(/s$/, '') : null;
      if (!tableName) {
        // An unknown plural relation is an empty list, not a missing key: the
        // auth flow maps over userRoles before any role row exists.
        if (key.endsWith('s')) out[key] = [];
        continue;
      }
      const table = tables[tableName]!;
      const children = table.filter((r) => r[`${name}Id`] === row.id);
      const childInclude = (include[key] as { include?: Record<string, unknown> } | undefined)?.include;
      if (children.length > 0) {
        out[key] = children.map((c) => hydrate(key, { ...c }, childInclude));
        continue;
      }
      const parent = table.find((r) => r.id === row[`${key}Id`]);
      if (parent) {
        out[key] = hydrate(key, { ...parent }, childInclude);
        continue;
      }
      // An empty to-many relation is [] and not undefined: Prisma returns an
      // empty array, and code that maps over it must not blow up.
      out[key] = key.endsWith('s') ? [] : null;
    }
    return out;
  }

  function model(name: string) {
    return {
      create: async ({ data, include }: { data: Record<string, unknown>; include?: Record<string, unknown> }) => {
        const row: Row = {
          id: (data.id as string) ?? nextId(),
          ...(name === 'tenant' ? { isActive: true } : {}),
          tenantId: (data.tenantId as string) ?? '',
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        // Workspace signup attaches the first user's system role in the same
        // Prisma create. Persist its join so login reads the actual grants.
        if (name === 'user') {
          const grant = (data.userRoles as {create?: {roleId:string}} | undefined)?.create;
          if (grant) {
            (tables.userRole ??= []).push({
              id:nextId(), tenantId:row.tenantId, userId:row.id, roleId:grant.roleId,
              createdAt:new Date(), updatedAt:new Date(),
            } as Row);
            delete row.userRoles;
          }
        }
        tables[name].push(row);
        return hydrate(name, { ...row }, include);
      },
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const d of data) {
          tables[name].push({ id: nextId(), tenantId: '', createdAt: new Date(), updatedAt: new Date(), ...d } as Row);
        }
        return { count: data.length };
      },
      update: async ({ where, data, include }: {
        where: Record<string, unknown>; data: Record<string, unknown>; include?: Record<string, unknown>;
      }) => {
        const row = tables[name].find((r) => matches(r, where));
        if (!row) throw new Error(`${name}.update: no row for ${JSON.stringify(where)}`);
        Object.assign(row, data, { updatedAt: new Date() });
        return hydrate(name, { ...row }, include);
      },
      upsert: async ({ where, create, update, include }: {
        where: Record<string, unknown>; create: Record<string, unknown>;
        update: Record<string, unknown>; include?: Record<string, unknown>;
      }) => {
        const existing = tables[name].find((r) => matches(r, where));
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return hydrate(name, { ...existing }, include);
        }
        const row: Row = {
          id: (create.id as string) ?? nextId(),
          tenantId: (create.tenantId as string) ?? '',
          createdAt: new Date(), updatedAt: new Date(), ...create,
        };
        tables[name].push(row);
        return hydrate(name, { ...row }, include);
      },
      updateMany: async ({ where, data }: { where?: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = tables[name].filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      findUnique: async ({ where, include }: { where: Record<string, unknown>; include?: Record<string, unknown> }) => {
        const row = tables[name].find((r) => matches(r, where));
        return row ? hydrate(name, row, include) : null;
      },
      findFirst: async ({ where, include }: { where?: Record<string, unknown>; include?: Record<string, unknown> }) => {
        const row = tables[name].find((r) => matches(r, where));
        return row ? hydrate(name, row, include) : null;
      },
      findFirstOrThrow: async ({ where }: { where?: Record<string, unknown> }) => {
        const row = tables[name].find((r) => matches(r, where));
        if (!row) throw new Error(`${name}.findFirstOrThrow: not found`);
        return row;
      },
      findMany: async (
        { where, skip, take, include }: {
          where?: Record<string, unknown>; skip?: number; take?: number; include?: Record<string, unknown>;
        } = {}
      ) => {
        let rows = tables[name].filter((r) => matches(r, where));
        if (skip) rows = rows.slice(skip);
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => hydrate(name, { ...r }, include));
      },
      count: async ({ where }: { where?: Record<string, unknown> } = {}) =>
        tables[name].filter((r) => matches(r, where)).length,
      aggregate: async () => ({ _count: { _all: tables[name].length } }),
      groupBy: async () => [],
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

export function createRecordingProducer() {
  const published: Array<{ topic: string; message: Record<string, unknown> }> = [];
  return {
    published,
    producer: {
      publish: async (topic: string, message: Record<string, unknown>) => {
        published.push({ topic, message });
      },
      connect: async () => undefined,
      disconnect: async () => undefined,
    },
  };
}


export function listRows(payload: string): Array<Record<string, unknown>> {
  const body = JSON.parse(payload);
  const d = body.data;
  if (Array.isArray(d)) return d;
  if (Array.isArray(d?.data)) return d.data;
  if (Array.isArray(d?.items)) return d.items;
  return [];
}
