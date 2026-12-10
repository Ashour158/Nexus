/**
 * In-memory stand-in for the approval-service Prisma client.
 *
 * Only the reads and writes the approval request path actually performs are
 * implemented, and they behave like the real client for the shapes it is given:
 * `findMany` honours the equality filters used by `listRequests`, `count` matches
 * the same filter, and `$transaction` runs the callback against the same store so
 * a row created inside it is visible afterwards.
 *
 * A double rather than a database because the behaviour under test is "did an
 * approver end up with a request they can see", which the route layer plus this
 * store can answer exactly, without requiring Postgres to run the suite.
 */

type Row = Record<string, any>;

export interface MemoryApprovalStore {
  policies: Row[];
  requests: Row[];
  steps: Row[];
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    return row[key] === value;
  });
}

export function createMemoryApprovalPrisma(seed: Partial<MemoryApprovalStore> = {}) {
  const store: MemoryApprovalStore = {
    policies: seed.policies ?? [],
    requests: seed.requests ?? [],
    steps: seed.steps ?? [],
  };

  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;

  const prisma: Row = {
    approvalPolicy: {
      findFirst: async ({ where }: Row) =>
        store.policies.find((p) => matchesWhere(p, where)) ?? null,
      findMany: async ({ where }: Row = {}) =>
        store.policies.filter((p) => matchesWhere(p, where ?? {})),
      create: async ({ data }: Row) => {
        const row = { id: nextId('policy'), createdAt: new Date(), ...data };
        store.policies.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => {
        const row = store.policies.find((p) => p.id === where.id);
        if (!row) throw new Error('policy not found');
        Object.assign(row, data);
        return row;
      },
    },
    approvalRequest: {
      create: async ({ data }: Row) => {
        const row = {
          id: nextId('req'),
          status: 'PENDING',
          createdAt: new Date(),
          ...data,
        };
        store.requests.push(row);
        return row;
      },
      findFirst: async ({ where }: Row) => {
        const found = store.requests.find((r) => matchesWhere(r, where));
        if (!found) return null;
        return {
          ...found,
          steps: store.steps.filter((s) => s.requestId === found.id),
          policy: store.policies.find((p) => p.id === found.policyId) ?? null,
        };
      },
      findMany: async ({ where, skip = 0, take = 20 }: Row = {}) =>
        store.requests
          .filter((r) => matchesWhere(r, where ?? {}))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(skip, skip + take)
          .map((r) => ({ ...r, steps: store.steps.filter((s) => s.requestId === r.id) })),
      count: async ({ where }: Row = {}) =>
        store.requests.filter((r) => matchesWhere(r, where ?? {})).length,
      update: async ({ where, data }: Row) => {
        const row = store.requests.find((r) => r.id === where.id);
        if (!row) throw new Error('request not found');
        Object.assign(row, data);
        return row;
      },
    },
    approvalStep: {
      createMany: async ({ data }: Row) => {
        for (const step of data) store.steps.push({ id: nextId('step'), ...step });
        return { count: data.length };
      },
      findMany: async ({ where }: Row) =>
        store.steps.filter((s) => matchesWhere(s, where ?? {})),
      update: async ({ where, data }: Row) => {
        const row = store.steps.find((s) => s.id === where.id);
        if (!row) throw new Error('step not found');
        Object.assign(row, data);
        return row;
      },
    },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
  };

  return { prisma: prisma as any, store };
}
