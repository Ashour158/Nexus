/**
 * In-memory stand-in for the Prisma client, for tests only.
 *
 * It implements the query surface this service uses: equality, `in`, `contains`,
 * range operators, `OR`/`AND`, composite unique keys, orderBy, take/skip, plus
 * create/update/updateMany/upsert/deleteMany. That is enough to push a message
 * or an event in through the provider interface and read it back through the
 * HTTP routes without a database, so CI needs no Postgres.
 */
type Row = Record<string, any>;

const OPERATORS = new Set(['in', 'contains', 'gte', 'gt', 'lte', 'lt', 'not', 'equals', 'mode', 'startsWith']);

function val(v: any): number {
  return v instanceof Date ? v.getTime() : typeof v === 'string' ? new Date(v).getTime() : v;
}

function isOperatorObject(v: any): boolean {
  return v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && Object.keys(v).some((k) => OPERATORS.has(k));
}

function matchesCondition(actual: any, condition: any): boolean {
  if (isOperatorObject(condition)) {
    if ('in' in condition && !condition.in.map((x: any) => String(x)).includes(String(actual))) return false;
    if ('not' in condition && actual === condition.not) return false;
    if ('contains' in condition) {
      const hay = String(actual ?? '');
      const needle = String(condition.contains);
      const found = condition.mode === 'insensitive' ? hay.toLowerCase().includes(needle.toLowerCase()) : hay.includes(needle);
      if (!found) return false;
    }
    if ('startsWith' in condition && !String(actual ?? '').startsWith(String(condition.startsWith))) return false;
    if ('gte' in condition && !(val(actual) >= val(condition.gte))) return false;
    if ('gt' in condition && !(val(actual) > val(condition.gt))) return false;
    if ('lte' in condition && !(val(actual) <= val(condition.lte))) return false;
    if ('lt' in condition && !(val(actual) < val(condition.lt))) return false;
    return true;
  }
  if (actual instanceof Date || condition instanceof Date) return val(actual) === val(condition);
  return actual === condition;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, condition] of Object.entries(where)) {
    if (condition === undefined) continue;
    if (key === 'OR') {
      if (!(condition as Row[]).some((c) => matches(row, c))) return false;
      continue;
    }
    if (key === 'AND') {
      if (!(condition as Row[]).every((c) => matches(row, c))) return false;
      continue;
    }
    if (key === 'NOT') {
      if (matches(row, condition as Row)) return false;
      continue;
    }
    // Composite unique key, e.g. tenantId_userId_provider_providerThreadId.
    if (key.includes('_') && condition && typeof condition === 'object' && !isOperatorObject(condition) && !(condition instanceof Date)) {
      const fields = key.split('_');
      const values = condition as Row;
      if (fields.length === Object.keys(values).length && fields.every((f) => f in values)) {
        if (!fields.every((f) => matchesCondition(row[f], values[f]))) return false;
        continue;
      }
    }
    if (!matchesCondition(row[key], condition)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  if (!orderBy) return rows;
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      for (const [field, dir] of Object.entries(clause)) {
        const av = val(a[field]);
        const bv = val(b[field]);
        if (av === bv) continue;
        const cmp = av > bv ? 1 : -1;
        return String(dir).toLowerCase() === 'desc' ? -cmp : cmp;
      }
    }
    return 0;
  });
}

let counter = 0;
function nextId(prefix = 'id'): string {
  counter += 1;
  return `${prefix}_${counter.toString(36).padStart(6, '0')}`;
}

class FakeTable {
  rows: Row[] = [];

  constructor(private readonly name: string) {}

  private applySelect(rows: Row[], args: any): Row[] {
    let out = sortRows(rows, args?.orderBy);
    if (typeof args?.skip === 'number') out = out.slice(args.skip);
    if (typeof args?.take === 'number') out = out.slice(0, args.take);
    return out.map((r) => ({ ...r }));
  }

  async findMany(args: any = {}) {
    return this.applySelect(this.rows.filter((r) => matches(r, args.where)), args);
  }

  async findFirst(args: any = {}) {
    const found = this.applySelect(this.rows.filter((r) => matches(r, args.where)), { ...args, take: 1 });
    return found[0] ?? null;
  }

  async findUnique(args: any = {}) {
    return this.findFirst(args);
  }

  async count(args: any = {}) {
    return this.rows.filter((r) => matches(r, args.where)).length;
  }

  async create(args: any) {
    const now = new Date();
    const row: Row = {
      id: args.data.id ?? nextId(this.name),
      createdAt: args.data.createdAt ?? now,
      updatedAt: args.data.updatedAt ?? now,
      ...args.data,
    };
    for (const [k, v] of Object.entries(row)) if (v === undefined) row[k] = null;
    this.rows.push(row);
    return { ...row };
  }

  async createMany(args: any) {
    const data = Array.isArray(args.data) ? args.data : [args.data];
    for (const d of data) await this.create({ data: d });
    return { count: data.length };
  }

  async update(args: any) {
    const row = this.rows.find((r) => matches(r, args.where));
    if (!row) {
      const err: any = new Error(`No ${this.name} found for update`);
      err.code = 'P2025';
      throw err;
    }
    Object.assign(row, args.data, { updatedAt: new Date() });
    for (const [k, v] of Object.entries(row)) if (v === undefined) row[k] = null;
    return { ...row };
  }

  async updateMany(args: any) {
    const targets = this.rows.filter((r) => matches(r, args.where));
    for (const row of targets) Object.assign(row, args.data, { updatedAt: new Date() });
    return { count: targets.length };
  }

  async upsert(args: any) {
    const row = this.rows.find((r) => matches(r, args.where));
    if (row) {
      Object.assign(row, args.update, { updatedAt: new Date() });
      return { ...row };
    }
    return this.create({ data: args.create });
  }

  async deleteMany(args: any = {}) {
    const keep = this.rows.filter((r) => !matches(r, args.where));
    const count = this.rows.length - keep.length;
    this.rows = keep;
    return { count };
  }

  async delete(args: any) {
    return this.deleteMany(args);
  }
}

export interface FakePrisma {
  emailConnection: FakeTable;
  emailMessage: FakeTable;
  emailThread: FakeTable;
  threadPresence: FakeTable;
  emailTemplate: FakeTable;
  calendarConnection: FakeTable;
  calendarEvent: FakeTable;
  $disconnect: () => Promise<void>;
  [key: string]: any;
}

export function createFakePrisma(): FakePrisma {
  return {
    emailConnection: new FakeTable('emailConnection'),
    emailMessage: new FakeTable('emailMessage'),
    emailThread: new FakeTable('emailThread'),
    threadPresence: new FakeTable('threadPresence'),
    emailTemplate: new FakeTable('emailTemplate'),
    calendarConnection: new FakeTable('calendarConnection'),
    calendarEvent: new FakeTable('calendarEvent'),
    $disconnect: async () => undefined,
  } as unknown as FakePrisma;
}
