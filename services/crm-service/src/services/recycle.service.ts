import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import { getReadBlockedFields } from '../lib/write-guards.js';
import type { CrmPrisma } from '../prisma.js';

/**
 * ─── Unified Recycle Bin ─────────────────────────────────────────────────────
 *
 * CRM records across the four core modules — leads, contacts, accounts, deals —
 * are SOFT-deleted by stamping `deletedAt` (contacts also flip `isActive=false`,
 * deals bump `version`). Each module already owns its own archive/restore
 * lifecycle + event emission; this service is the single, tenant-scoped surface
 * that reads those four tables UNIFORMLY so recovery is one screen, not four.
 *
 * It never re-implements per-module delete/restore semantics: RESTORE delegates
 * to the module's own restore method (which re-emits `*.restored` and keeps
 * relations intact), so behavior stays identical to the per-module restore
 * endpoints. The bin adds three things on top: a merged cross-module LIST, an
 * admin-only PERMANENT (hard) delete, and an admin-only retention PURGE.
 */

export type RecycleModule = 'leads' | 'contacts' | 'accounts' | 'deals';

export const RECYCLE_MODULES: RecycleModule[] = ['leads', 'contacts', 'accounts', 'deals'];

export function isRecycleModule(v: string): v is RecycleModule {
  return (RECYCLE_MODULES as string[]).includes(v);
}

export interface RecycleBinItem {
  module: RecycleModule;
  id: string;
  label: string;
  ownerId: string | null;
  deletedAt: Date;
  archiveHeldAt: Date | null;
  purgeAfter: Date;
  deletedBy: string | null;
  deletedByName: string | null;
}

export interface RecycleBinPage {
  items: RecycleBinItem[];
  total: number;
  page: number;
  pageSize: number;
  countsByModule: Record<RecycleModule, number>;
}

/** A per-module restore delegate — the module service's own `restore*` method. */
export type ModuleRestorer = (tenantId: string, id: string, ownerId?: string) => Promise<unknown>;

export interface RecycleServiceDeps {
  prisma: CrmPrisma;
  restorers: Record<RecycleModule, ModuleRestorer>;
}

// ─── Per-module adapters ──────────────────────────────────────────────────────
// Each module maps to its Prisma delegate, the columns needed to build a preview
// label, a label builder, and the free-text search fields for `q`.

const DAY = 86_400_000;
export function retentionDays(): number {
  const days = Number(process.env.RECYCLE_BIN_RETENTION_DAYS);
  return Number.isSafeInteger(days) && days > 0 && days <= 1_000_000 ? days : 30;
}

type RawRow = Record<string, unknown>;
type PurgeCounts = { purged: number; skipped: number; held: number; linked: number };

interface ModuleAdapter {
  delegate: (prisma: CrmPrisma) => {
    findMany: (args: unknown) => Promise<RawRow[]>;
    count: (args: unknown) => Promise<number>;
    deleteMany: (args: unknown) => Promise<{ count: number }>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
  };
  /** Columns to select for list rows (in addition to the shared soft-delete cols). */
  select: Record<string, true>;
  /** Build the human preview label from a raw row. */
  label: (row: RawRow) => string;
  /** Fields the `q` free-text filter matches against (case-insensitive contains). */
  searchFields: string[];
}

const SHARED_SELECT = {
  id: true,
  ownerId: true,
  deletedAt: true,
  archiveHeldAt: true,
  deletedBy: true,
  deletedByName: true,
} as const;

function str(v: unknown): string {
  return v == null ? '' : String(v);
}

const ADAPTERS: Record<RecycleModule, ModuleAdapter> = {
  leads: {
    delegate: (p) => p.lead as never,
    select: { firstName: true, lastName: true, company: true, email: true },
    label: (r) => {
      const name = `${str(r.firstName)} ${str(r.lastName)}`.trim();
      const company = str(r.company);
      return company ? `${name || '(no name)'} — ${company}` : name || str(r.email) || '(untitled lead)';
    },
    searchFields: ['firstName', 'lastName', 'company', 'email'],
  },
  contacts: {
    delegate: (p) => p.contact as never,
    select: { firstName: true, lastName: true, email: true },
    label: (r) => `${str(r.firstName)} ${str(r.lastName)}`.trim() || str(r.email) || '(untitled contact)',
    searchFields: ['firstName', 'lastName', 'email'],
  },
  accounts: {
    delegate: (p) => p.account as never,
    select: { name: true, code: true },
    label: (r) => str(r.name) || str(r.code) || '(untitled account)',
    searchFields: ['name', 'code'],
  },
  deals: {
    delegate: (p) => p.deal as never,
    select: { name: true },
    label: (r) => str(r.name) || '(untitled deal)',
    searchFields: ['name'],
  },
};

function whereForModule(module: RecycleModule, tenantId: string, blocked: Set<string>, q?: string): Record<string, unknown> {
  const base: Record<string, unknown> = { tenantId, deletedAt: { not: null } };
  const query = q?.trim();
  if (query) {
    base.OR = ADAPTERS[module].searchFields.filter(f => !blocked.has(f)).map((f) => ({
      [f]: { contains: query, mode: 'insensitive' },
    }));
  }
  return base;
}

function toItem(module: RecycleModule, row: RawRow): RecycleBinItem {
  return {
    module,
    archiveHeldAt: (row.archiveHeldAt as Date | null) ?? null,
    purgeAfter: new Date((row.deletedAt as Date).getTime() + retentionDays() * DAY),
    id: str(row.id),
    label: ADAPTERS[module].label(row),
    ownerId: (row.ownerId as string | null) ?? null,
    deletedAt: row.deletedAt as Date,
    deletedBy: (row.deletedBy as string | null) ?? null,
    deletedByName: (row.deletedByName as string | null) ?? null,
  };
}

export function createRecycleService(deps: RecycleServiceDeps) {
  const { prisma } = deps;

  /**
   * Resolve missing `deletedByName` values for a page of items from the `User`
   * table (best-effort — a lookup miss just leaves the name null).
   */
  async function hydrateDeleterNames(tenantId: string, items: RecycleBinItem[]): Promise<void> {
    const missing = [...new Set(items.filter((i) => !i.deletedByName && i.deletedBy).map((i) => i.deletedBy as string))];
    if (missing.length === 0) return;
    try {
      const users = await prisma.user.findMany({
        where: { tenantId, id: { in: missing } },
        select: { id: true, firstName: true, lastName: true, email: true },
      });
      const byId = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim() || u.email]));
      for (const item of items) {
        if (!item.deletedByName && item.deletedBy) {
          item.deletedByName = byId.get(item.deletedBy) ?? null;
        }
      }
    } catch {
      /* best-effort — never fail the list on a name-resolution error */
    }
  }

  /**
   * Cross-module list of soft-deleted records, newest-deleted first. When
   * `module` is given the query hits a single table (true SQL pagination);
   * otherwise the four tables are merged: we pull the top `page*pageSize` from
   * each (bounded), sort by `deletedAt` desc, then slice the requested page.
   * `total` and `countsByModule` are always exact via per-table counts.
   */
  async function list(
    tenantId: string,
    opts: {
      roles?: string[];
      allowedModules?: RecycleModule[];
      unrestrictedModules?: RecycleModule[];
      ownerId?: string;
      module?: RecycleModule;
      q?: string;
      page?: number;
      pageSize?: number;
    } = {}
  ): Promise<RecycleBinPage> {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 25)));
    const allowed = opts.allowedModules ?? RECYCLE_MODULES;
    if (opts.module && !allowed.includes(opts.module)) throw new BusinessRuleError('Module unavailable');
    const modules = opts.module ? [opts.module] : allowed;

    const blocked = new Map(await Promise.all(modules.map(async m =>
      [m, await getReadBlockedFields(prisma, tenantId, m.slice(0, -1), opts.roles)] as const)));
    const visibleItem = (m: RecycleModule, row: RawRow) => {
      const visible = { ...row };
      for (const key of blocked.get(m) ?? []) {
        if (key in ADAPTERS[m].select || key === 'deletedByName' || key === 'deletedBy' || key === 'ownerId') delete visible[key];
      }
      if (blocked.get(m)?.has('deletedByName')) delete visible.deletedBy;
      return toItem(m, visible);
    };
    const where = (m: RecycleModule) => ({
      ...whereForModule(m, tenantId, blocked.get(m) ?? new Set(), opts.q),
      ...(opts.ownerId && !opts.unrestrictedModules?.includes(m) ? { ownerId: opts.ownerId } : {}),
    });
    const counts = await Promise.all(
      modules.map((m) => ADAPTERS[m].delegate(prisma).count({ where: where(m) }))
    );
    const countsByModule = RECYCLE_MODULES.reduce((acc, m) => {
      acc[m] = 0;
      return acc;
    }, {} as Record<RecycleModule, number>);
    modules.forEach((m, i) => {
      countsByModule[m] = counts[i] ?? 0;
    });
    const total = counts.reduce((a, b) => a + b, 0);

    let items: RecycleBinItem[];
    if (opts.module) {
      const rows = await ADAPTERS[opts.module].delegate(prisma).findMany({
        where: where(opts.module),
        select: { ...SHARED_SELECT, ...ADAPTERS[opts.module].select },
        orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      });
      items = rows.map((r) => visibleItem(opts.module as RecycleModule, r));
    } else {
      // Merge across modules: fetch enough from each to cover the requested page.
      const perTable = page * pageSize;
      if (perTable > 10000) throw new BusinessRuleError('Choose a module or refine your search for more records.');
      const grouped = await Promise.all(
        modules.map(async (m) => {
          const rows = await ADAPTERS[m].delegate(prisma).findMany({
            where: where(m),
            select: { ...SHARED_SELECT, ...ADAPTERS[m].select },
            orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
            take: perTable,
          });
          return rows.map((r) => visibleItem(m, r));
        })
      );
      const merged = grouped.flat().sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime());
      items = merged.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize);
    }

    await hydrateDeleterNames(tenantId, items);
    return { items, total, page, pageSize, countsByModule };
  }

  /** Assert the record exists in-tenant and is currently soft-deleted. */
  async function loadDeletedOrThrow(module: RecycleModule, tenantId: string, id: string, ownerId?: string): Promise<RawRow> {
    const row = await ADAPTERS[module].delegate(prisma).findMany({
      where: { id, tenantId, ...(ownerId !== undefined && {ownerId}), deletedAt: { not: null } },
      select: { ...SHARED_SELECT, ...ADAPTERS[module].select },
      take: 1,
    });
    if (row.length === 0) throw new NotFoundError(`Recycle-bin ${module}`, id);
    return row[0] as RawRow;
  }

  // Child records are archived independently. Restoring a parent never
  // revives an unrelated deletion or bypasses a child hold.
  async function restore(module: RecycleModule, tenantId: string, id: string, ownerId?: string): Promise<unknown> {
    const row = await loadDeletedOrThrow(module, tenantId, id, ownerId);
    if (row.archiveHeldAt) throw new BusinessRuleError('Release the archive hold before restoring this record.');
    return deps.restorers[module](tenantId, id, ownerId);
  }

  /** A stale release cannot undo a newer hold, even after restoring and re-archiving. */
  async function setHold(module: RecycleModule, tenantId: string, id: string, actor: string,
    deletedAt: Date, previous: Date | null, reason: string) {
    const archiveHeldAt = previous ? null : new Date();
    return prisma.$transaction(async tx => {
      const { count } = await ADAPTERS[module].delegate(tx as unknown as CrmPrisma).updateMany({
        where: { tenantId, id, deletedAt, archiveHeldAt: previous },
        data: { archiveHeldAt },
      });
      if (count !== 1) throw new BusinessRuleError('The archived record changed. Refresh the list and try again.');
      await tx.fieldChangeLog.create({
        data: {
          tenantId, objectType: module.slice(0, -1), objectId: id,
          fieldName: 'archiveHold', changedBy: actor,
          oldValue: previous?.toISOString() ?? null,
          newValue: (previous ? 'Released' : 'Placed') + ' (' + reason + ')',
        },
      });
      return { id, archiveHeldAt };
    });
  }

  async function hardDelete(module: RecycleModule, tenantId: string, id: string): Promise<{ id: string; module: RecycleModule; purged: true }> {
    const row = await loadDeletedOrThrow(module, tenantId, id);
    const cutoff = new Date(Date.now() - retentionDays() * DAY);
    if (row.archiveHeldAt || (row.deletedAt as Date) >= cutoff) {
      throw new BusinessRuleError('This record is under hold or still within the retention period.');
    }
    const { count } = await ADAPTERS[module].delegate(prisma).deleteMany({
      where: { tenantId, id, archiveHeldAt: null, deletedAt: { equals: row.deletedAt, lt: cutoff } },
    }).catch((err: unknown) => {
      if ((err as { code?: string })?.code !== 'P2003') throw err;
      throw new BusinessRuleError('Cannot delete a record that has dependencies.');
    });
    if (!count) throw new BusinessRuleError('The archived record changed. Refresh the list and try again.');
    return { id, module, purged: true };
  }

  /**
   * Retention PURGE — admin-gated hard delete of every record soft-deleted more
   * than `olderThanDays` ago (optionally within a single module). Deletes
   * per-record with try/catch so a single FK-blocked row is skipped rather than
   * aborting the whole purge. NEVER runs automatically — only on this explicit
   * admin call. Returns per-module purged/skipped counts.
   */
  async function purge(
    tenantId: string,
    opts: { olderThanDays: number; module?: RecycleModule }
  ): Promise<PurgeCounts & { cutoff: string; byModule: Record<string, PurgeCounts> }> {
    const days = opts.olderThanDays;
    if (!Number.isSafeInteger(days) || days < retentionDays() || days > 1_000_000) {
      throw new BusinessRuleError('Purge period must respect the current retention policy.');
    }
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // Children before parents to minimise avoidable FK skips.
    const order: RecycleModule[] = opts.module ? [opts.module] : ['deals', 'leads', 'contacts', 'accounts'];

    const byModule: Record<string, PurgeCounts> = {};
    let purged = 0;
    let skipped = 0;
    let held = 0;
    let linked = 0;

    for (const m of order) {
      const delegate = ADAPTERS[m].delegate(prisma);
      const aged = { tenantId, deletedAt: { not: null, lt: cutoff } };
      const onHold = await delegate.count({ where: { ...aged, archiveHeldAt: { not: null } } });
      // Exclude protected parents before the batch limit. A page of linked
      // accounts must not prevent later eligible records from being processed.
      const dependencies = m === 'accounts' ? { OR: [{ contacts: { some: {} } }, { deals: { some: {} } }] } : null;
      let blocked = dependencies ? await delegate.count({
        where: { ...aged, archiveHeldAt: null, ...dependencies },
      }) : 0;
      const rows = await delegate.findMany({
        where: { ...aged, archiveHeldAt: null, ...(dependencies && { NOT: dependencies }) },
        select: { id: true, deletedAt: true },
        orderBy: [{ deletedAt: 'asc' }, { id: 'asc' }],
        take: 5000,
      });
      let p = 0;
      let s = onHold + blocked;
      for (const row of rows) {
        try {
          const { count } = await ADAPTERS[m].delegate(prisma).deleteMany({
            where: { id: str(row.id), tenantId, archiveHeldAt: null, deletedAt: { equals: row.deletedAt, lt: cutoff } },
          });
          if (count === 1) p += 1;
          else s += 1;
        } catch (error) {
          if ((error as { code?: string })?.code !== 'P2003') throw error;
          blocked += 1;
          s += 1; // New dependency since the scan. Keep processing the batch.
        }
      }
      byModule[m] = { purged: p, skipped: s, held: onHold, linked: blocked };
      purged += p;
      skipped += s;
      held += onHold;
      linked += blocked;
    }

    return { cutoff: cutoff.toISOString(), purged, skipped, held, linked, byModule };
  }

  return { list, restore, hardDelete, purge, setHold };
}

export type RecycleService = ReturnType<typeof createRecycleService>;
