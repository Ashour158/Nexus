import { Prisma, type PrismaClient } from '../../../node_modules/.prisma/outbox-relay-client/index.js';
import type { OutboxMessage } from './relay.js';

export type CrmRow = OutboxMessage & { dispatchTenant: string; dispatchProjection?: boolean };

/** Old databases use FIFO until the index migration has completed. */
export async function crmDispatchIndexes(db: Pick<PrismaClient, '$queryRaw'>) {
  const [result] = await db.$queryRaw<{ ready: boolean; split: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_index
      WHERE indexrelid = to_regclass('outbox_crm_tenant_dispatch_idx')
        AND indrelid = to_regclass('"OutboxMessage"') AND indisvalid
    ) AS ready, (
      SELECT count(*) = 2 FROM pg_index
      WHERE indexrelid IN (to_regclass('outbox_crm_lane_dispatch_idx'),
                           to_regclass('outbox_crm_lane_predecessor_idx'))
        AND indrelid = to_regclass('"OutboxMessage"') AND indisvalid
    ) AS split
  `;
  return { ready: result?.ready === true, split: result?.split === true };
}

// One bounded seek per lane. The two ranges can differ by millions of
// records. Read IDs first, before ranking, joins to full payloads or locks.
// An older event on the opposite lane is a fence for this aggregate and
// all later rows in this lane. That includes leased and retrying rows.
function interleaved(size: number, cursor: string, preferProjection: boolean) {
  const lane = Prisma.sql`crm_activity_projection_v1(topic, "tenantId", "aggregateId", "eventType", headers, payload)`;
  const tenant = Prisma.sql`COALESCE("tenantId", headers->>'tenantId', '')`;
  return Prisma.sql`
    WITH candidates AS MATERIALIZED (
      SELECT candidate.id, candidate."createdAt", candidate."aggregateId", lanes.projection
      FROM (VALUES (false), (true)) AS lanes(projection)
      CROSS JOIN LATERAL (
        SELECT ${lane} AS kind, ${tenant} AS owner, id, "createdAt", "aggregateId"
        FROM "OutboxMessage"
        WHERE status IN ('PENDING', 'PROCESSING')
          AND (${lane}, ${tenant}) >= (lanes.projection, t.tenant)
        ORDER BY 1, 2, "createdAt", id
        LIMIT ${size}
      ) candidate
      WHERE candidate.kind = lanes.projection AND candidate.owner = t.tenant
    ), prerequisite AS MATERIALIZED (
      -- A new task can enqueue a projection AND an ordinary Activity event.
      -- Pull only the earliest predecessor of the ordinary head forward,
      -- even when it is buried behind a million unrelated projections.
      -- Include live leases so another relay cannot pass a claimed predecessor.
      SELECT blocker.* FROM (
        SELECT * FROM candidates WHERE NOT projection ORDER BY "createdAt", id LIMIT 1
      ) head
      CROSS JOIN LATERAL (
        SELECT id, "createdAt", "aggregateId" FROM "OutboxMessage"
        WHERE status IN ('PENDING', 'PROCESSING')
          AND "aggregateId" = head."aggregateId"
          AND ${tenant} = t.tenant AND ${lane} = (NOT head.projection)
          AND ("createdAt", id) < (head."createdAt", head.id)
        ORDER BY "createdAt", id LIMIT 1
      ) blocker
    )
    SELECT id, projection, row_number() OVER (
      ORDER BY ordinal, (projection = preferred) DESC
    ) AS ordinal, preferred
    FROM (
      SELECT id, projection, row_number() OVER lane_window AS ordinal,
             bool_or(EXISTS (
               SELECT 1 FROM "OutboxMessage"
               WHERE status IN ('PENDING', 'PROCESSING')
                 AND "aggregateId" = candidate."aggregateId"
                 AND ${tenant} = t.tenant
                 AND ${lane} = (NOT candidate.projection)
                 AND ("createdAt", id) < (candidate."createdAt", candidate.id)
             )) OVER lane_window AS stalled,
             CASE WHEN t.tenant <= ${cursor} THEN NOT ${preferProjection}
                  ELSE ${preferProjection} END AS preferred
      FROM (
        SELECT c.*, false AS promoted FROM candidates c
        WHERE NOT EXISTS (SELECT 1 FROM prerequisite p WHERE p.id = c.id)
        UNION ALL
        SELECT p.*, true AS projection, true AS promoted FROM prerequisite p
      ) candidate
      WINDOW lane_window AS (PARTITION BY projection ORDER BY promoted DESC, "createdAt", id)
    ) ranked WHERE NOT stalled
  `;
}

/**
 * Seek to the next distinct tenant via the partial index, wrapping once at
 * the end. Avoid scanning every row of a large import to discover tenants.
 * The inner LIMIT is important: bound the ordered ID scan before ranking
 * and fetch full payloads only for the selected batch.
 */
export async function crmBatch(db: Pick<PrismaClient, '$queryRaw'>, cursor: string, size: number,
  split = false, preferProjection = false) {
  const selection = split ? interleaved(size, cursor, preferProjection) : Prisma.sql`
        SELECT id, false AS projection, false AS preferred, row_number() OVER (ORDER BY "createdAt", id) AS ordinal FROM (
          -- Seek to the start of this tenant's range, bound the index walk,
          -- then discard spillover. Equality before LIMIT can force a bitmap
          -- scan and sort of every row in a million-message tenant.
          SELECT COALESCE("tenantId", headers->>'tenantId', '') AS lane_tenant,
                 id, "createdAt" FROM "OutboxMessage"
          WHERE status IN ('PENDING', 'PROCESSING')
            AND COALESCE("tenantId", headers->>'tenantId', '') >= t.tenant
          ORDER BY 1, "createdAt", id
          LIMIT ${size}
        ) lane WHERE lane_tenant = t.tenant
  `;
  const rows = await db.$queryRaw<(CrmRow & { preferred: boolean })[]>`
    WITH RECURSIVE tenants (tenant, first_tenant, turn) AS (
      SELECT initial, initial, 1 FROM (
        SELECT COALESCE(
          (SELECT COALESCE("tenantId", headers->>'tenantId', '') FROM "OutboxMessage"
            WHERE status IN ('PENDING', 'PROCESSING')
              AND COALESCE("tenantId", headers->>'tenantId', '') > ${cursor}
            ORDER BY 1 LIMIT 1),
          (SELECT COALESCE("tenantId", headers->>'tenantId', '') FROM "OutboxMessage"
            WHERE status IN ('PENDING', 'PROCESSING') ORDER BY 1 LIMIT 1)
        ) AS initial
      ) seed WHERE initial IS NOT NULL
      UNION ALL
      SELECT next_tenant, first_tenant, turn + 1 FROM tenants t
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          (SELECT COALESCE("tenantId", headers->>'tenantId', '') FROM "OutboxMessage"
            WHERE status IN ('PENDING', 'PROCESSING')
              AND COALESCE("tenantId", headers->>'tenantId', '') > t.tenant
            ORDER BY 1 LIMIT 1),
          (SELECT COALESCE("tenantId", headers->>'tenantId', '') FROM "OutboxMessage"
            WHERE status IN ('PENDING', 'PROCESSING') ORDER BY 1 LIMIT 1)
        ) AS next_tenant
      ) successor
      WHERE turn < ${size} AND next_tenant <> first_tenant
    ), picked AS MATERIALIZED (
      SELECT q.id, t.tenant, q.ordinal, t.turn, q.projection, q.preferred
      FROM tenants t
      CROSS JOIN LATERAL (
        ${selection}
      ) q
      ORDER BY q.ordinal, t.turn
      LIMIT ${size}
    )
    SELECT m.id, m.topic, m.payload, m.headers, m."aggregateId", m.status,
           m."createdAt", m."updatedAt", m."sentAt", m.error, p.tenant AS "dispatchTenant",
           p.projection AS "dispatchProjection", p.preferred
    FROM picked p JOIN "OutboxMessage" m ON m.id = p.id
    ORDER BY p.ordinal, p.turn
  `;
  // Every tenant is represented in the first round. When there are more
  // tenants than slots this advances the next poll beyond this batch.
  // Flip lane preference on each complete tenant rotation. A batch of one
  // still services both queues even when the tenant count is even.
  const tenants = new Map(rows.map(row => [row.dispatchTenant, row.preferred]));
  const last = [...tenants.entries()].at(-1);
  return { rows, cursor: last?.[0] ?? cursor, preferProjection: last?.[1] ?? preferProjection };
}
