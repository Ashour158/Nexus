import type { PrismaClient } from '../../../node_modules/.prisma/outbox-relay-client/index.js';
import type { OutboxMessage } from './relay.js';

export type CrmRow = OutboxMessage & { dispatchTenant: string };

/** Old databases use FIFO until the index migration has completed. */
export async function crmIndexReady(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  const [result] = await db.$queryRaw<{ ready: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_index
      WHERE indexrelid = to_regclass('outbox_crm_tenant_dispatch_idx')
        AND indrelid = to_regclass('"OutboxMessage"') AND indisvalid
    ) AS ready
  `;
  return result?.ready === true;
}

/**
 * Seek to the next distinct tenant via the partial index, wrapping once at
 * the end. Avoid scanning every row of a large import to discover tenants.
 * The inner LIMIT is important: bound the ordered ID scan before ranking
 * and fetch full payloads only for the selected batch.
 */
export async function crmBatch(db: Pick<PrismaClient, '$queryRaw'>, cursor: string, size: number) {
  const rows = await db.$queryRaw<CrmRow[]>`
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
      SELECT q.id, t.tenant, q.ordinal, t.turn
      FROM tenants t
      CROSS JOIN LATERAL (
        SELECT id, row_number() OVER (ORDER BY "createdAt", id) AS ordinal FROM (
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
      ) q
      ORDER BY q.ordinal, t.turn
      LIMIT ${size}
    )
    SELECT m.id, m.topic, m.payload, m.headers, m."aggregateId", m.status,
           m."createdAt", m."updatedAt", m."sentAt", m.error, p.tenant AS "dispatchTenant"
    FROM picked p JOIN "OutboxMessage" m ON m.id = p.id
    ORDER BY p.ordinal, p.turn
  `;
  // Every tenant is represented in the first round. When there are more
  // tenants than slots this advances the next poll beyond this batch.
  const tenants = new Set(rows.map(row => row.dispatchTenant));
  return { rows, cursor: [...tenants].at(-1) ?? cursor };
}
