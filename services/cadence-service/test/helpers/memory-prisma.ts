/**
 * A tiny in-memory stand-in for the handful of Prisma calls these tests make.
 *
 * It is deliberately dumb: rows are plain objects, `include` is satisfied by
 * seeding the nested object on the row, and the `where` matcher understands
 * equality plus `lte`/`gte`/`lt`/`gt`. The point is to let the real service code
 * and the real HTTP routes run, not to imitate Prisma.
 */
type Row = Record<string, any>;

export function matchesWhere(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if (Object.keys(value).some(k => !['lte','gte','lt','gt','not'].includes(k))) {
        return !!row[key] && matchesWhere(row[key], value);
      }
      if ('not' in value && row[key] === value.not) return false;
      if ('lte' in value && !(row[key] <= value.lte)) return false;
      if ('gte' in value && !(row[key] >= value.gte)) return false;
      if ('lt' in value && !(row[key] < value.lt)) return false;
      if ('gt' in value && !(row[key] > value.gt)) return false;
      return true;
    }
    return row[key] === value;
  });
}

function sortRows(rows: Row[], orderBy?: Row): Row[] {
  if (!orderBy) return rows;
  const [field, direction] = Object.entries(orderBy)[0] ?? [];
  if (!field) return rows;
  return [...rows].sort((a, b) => {
    const left = a[field];
    const right = b[field];
    const cmp = left === right ? 0 : left < right ? -1 : 1;
    return direction === 'desc' ? -cmp : cmp;
  });
}

export function memoryTable(rows: Row[], idPrefix = 'row') {
  let sequence = rows.length;
  return {
    rows,
    async findMany(args: Row = {}) {
      const found = rows.filter((row) => matchesWhere(row, args.where));
      const sorted = sortRows(found, args.orderBy);
      return args.take ? sorted.slice(0, args.take) : sorted;
    },
    async findFirst(args: Row = {}) {
      const found = rows.find((row) => matchesWhere(row, args.where));
      return found ?? null;
    },
    async findFirstOrThrow(args: Row = {}) {
      const found = rows.find((row) => matchesWhere(row, args.where));
      if (!found) throw new Error('No matching row');
      return found;
    },
    async createMany({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) {
      let count = 0;
      for (const row of data) {
        if (row.id && rows.some(item => item.id === row.id)) {
          if (skipDuplicates) continue;
          throw new Error('Duplicate id');
        }
        rows.push({ ...row });
        count++;
      }
      return { count };
    },
    async findUnique(args: Row = {}) {
      const found = rows.find((row) => matchesWhere(row, args.where));
      return found ?? null;
    },
    async count(args: Row = {}) {
      return rows.filter((row) => matchesWhere(row, args.where)).length;
    },
    async create(args: Row) {
      sequence += 1;
      const row = { id: `${idPrefix}_${sequence}`, ...args.data };
      rows.push(row);
      return row;
    },
    async update(args: Row) {
      const row = rows.find((candidate) => matchesWhere(candidate, args.where));
      if (!row) throw new Error(`no row matched ${JSON.stringify(args.where)}`);
      Object.assign(row, args.data);
      return row;
    },
    async updateMany(args: Row) {
      const found = rows.filter((row) => matchesWhere(row, args.where));
      for (const row of found) Object.assign(row, args.data);
      return { count: found.length };
    },
    async deleteMany(args: Row = {}) {
      const found = rows.filter((row) => matchesWhere(row, args.where));
      for (const row of found) rows.splice(rows.indexOf(row), 1);
      return { count: found.length };
    },
  };
}

/** Build a Prisma-shaped object from a map of table name → rows. */
export function memoryPrisma(spec: Record<string, Row[]>): Record<string, any> {
  const prisma: Record<string, any> = {};
  for (const [name, rows] of Object.entries(spec)) {
    prisma[name] = memoryTable(rows, name);
  }
  prisma.$transaction = async (run: (tx: typeof prisma) => Promise<unknown>) => {
    const snapshot = structuredClone(spec);
    try {
      return await run(prisma);
    } catch (error) {
      for (const [table, rows] of Object.entries(snapshot)) {
        const original = spec[table]!;
        original.splice(0, original.length, ...rows);
      }
      throw error;
    }
  };
  return prisma;
}
