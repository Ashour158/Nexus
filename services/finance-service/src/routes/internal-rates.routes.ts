import { Money, precision } from '../lib/settlement-engine.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FinancePrisma } from '../prisma.js';
import { enterTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';

/**
 * Internal rates API — the read-only currency and exchange-rate surface the mesh
 * needs.
 *
 * Why this exists: analytics-service, crm-service and planning-service all read
 * `/api/v1/currencies` and `/api/v1/exchange-rates` on the user routes with the
 * mesh token as a Bearer. Those routes authorise a person by JWT and permission,
 * and the shared token is not one, so every call was 401'd. Two of the three
 * swallowed it into a fallback that converts 1:1 and looks like data; the third
 * failed loudly. A 1:1 conversion is not a degraded conversion, it is a wrong
 * number in a forecast.
 *
 * Scope, deliberately: the two reads only. No currency writes, no rate writes -
 * creating a currency or an exchange rate stays a human action on the user route.
 *
 * Trust model: `x-service-token`, the same header the other internal routes use,
 * with the tenant from `x-tenant-id`. It cannot choose a tenant from the body.
 */
function tenantIdFromRequest(request: FastifyRequest): string | undefined {
  const header = request.headers['x-tenant-id'];
  return typeof header === 'string' && header.length > 0 ? header : undefined;
}

export async function registerInternalRatesRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      // Bind the tenant for the whole request, once the caller is authenticated.
      //
      // The handlers below each verify the internal service token themselves and
      // answer 401 - that stays where it is. What none of them did was put a tenant
      // in scope, and finance-service's client is the tenant-scoped one, so every
      // internal call that touched a tenant row answered 500 'ran with no tenant in
      // scope'. The token authenticates the CALLER; it says nothing about which
      // tenant the work belongs to, and that is what this reads.
      //
      // `enterTenantScope` is the request-path seeder: it enters the scope for the
      // rest of this request's async context, so the handler and everything it
      // awaits run bound. A hook that runs for an unauthenticated caller binds
      // nothing, and the handler still answers 401 before it touches a row.
      r.addHook('preHandler', async (request) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) return;
        const tenantId = tenantIdFromRequest(request);
        if (tenantId) enterTenantScope({ tenantId });
      });

      // Reporting snapshots are read-only. Do not expose line items, buyer details or payment data.
      r.get('/internal/reporting/ledger', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) return reply.code(401).send({ success: false });
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) return reply.code(400).send({ success: false });
        const page = request.query as { dataset?: string; after?: string };
        if (page.after !== undefined && (typeof page.after !== 'string' || !page.after || page.after.length > 256)) {
          return reply.code(400).send({ success: false });
        }
        const take = 500;
        const options = { take, orderBy: { id: 'asc' as const } };
        const scope = { tenantId, ...(page.after ? { id: { gt: page.after } } : {}) };
        const oldest = page.after ? null : await prisma.outboxMessage.findFirst({
          where: { tenantId, status: { in: ['FAILED', 'PROCESSING', 'PENDING'] } },
          orderBy: { createdAt: 'asc' }, select: { createdAt: true },
        });
        if (page.dataset !== 'orders' && page.dataset !== 'quotes' && page.dataset !== 'invoices') return reply.code(400).send({ success: false });
        const money = { id: true, accountId: true, currency: true, total: true, status: true, updatedAt: true } as const;
        if (page.dataset === 'orders' && !page.after) {
          const checks = await prisma.$queryRaw<Array<{ ready: boolean }>>`
            SELECT count(*) = 2 AS ready FROM pg_trigger
            WHERE tgrelid = '"SalesOrder"'::regclass AND tgenabled IN ('O','A')
              AND tgname IN ('reporting_order_guarded_revision', 'reporting_order_delta')`;
          if (!checks[0]?.ready) return reply.code(503).send({ success: false });
        }
        const data = page.dataset === 'orders'
          ? await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT id, "accountId", "quoteId", "dealId", "createdAt", "updatedAt", currency, total::text AS total,
                status::text AS status, "reportingRevision"::text AS "sourceRevision"
              FROM "SalesOrder" WHERE "tenantId" = ${tenantId} AND id > ${page.after ?? ''}
              ORDER BY id ASC LIMIT ${take}`
          : page.dataset === 'quotes'
          ? await prisma.quote.findMany({ ...options, where: { ...scope, archivedAt: null },
            select: { ...money, dealId: true, createdAt: true } })
          : await prisma.invoice.findMany({ ...options, where: { ...scope, issuedAt: { not: null } },
            select: { ...money, issuedAt: true, sentAt: true } });
        return reply.send({ success: true, data, oldest: oldest?.createdAt ?? null,
          next: data.length === take ? data[take - 1]?.id : null });
      });

      // Only settled, order-linked invoices count. Re-reading the ledger lets
      // payment and bounce events arrive out of order without double counting.
      r.get('/internal/rates/commission-receipts', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: 'Unauthorized' });
        }
        const tenantId = tenantIdFromRequest(request);
        const query = request.query as { invoiceId?: string; dealId?: string };
        if (!tenantId || (!query.invoiceId && !query.dealId)) return reply.code(400).send({ success: false });
        const dealId = query.invoiceId
          ? (await prisma.invoice.findFirst({
              where: { tenantId, id: query.invoiceId, order: { tenantId } },
              select: { order: { select: { dealId: true } } },
            }))?.order?.dealId : query.dealId;
        if (!dealId) return reply.send({ success: true, data: null });
        const [receipts, quotes] = await Promise.all([
          // A PAID flag alone cannot prove settlement. Compare each invoice
          // to its own completed receipts before aggregating by currency, so
          // two offsetting discrepancies cannot masquerade as cleared cash.
          prisma.$queryRaw<Array<{ currency: string; amount: string }>>`
            SELECT cleared.currency, SUM(cleared.amount)::text AS amount
            FROM (
              SELECT i.id, i.currency, SUM(p.amount) AS amount
              FROM "Invoice" i
              JOIN "SalesOrder" o ON o.id = i."orderId" AND o."tenantId" = i."tenantId"
              JOIN "Payment" p ON p."invoiceId" = i.id AND p."tenantId" = i."tenantId"
              WHERE i."tenantId" = ${tenantId} AND o."dealId" = ${dealId}
                AND o.status IN ('CONFIRMED', 'FULFILLING', 'FULFILLED', 'CLOSED')
                AND o."cancelledAt" IS NULL AND i."voidedAt" IS NULL
                AND o.currency = i.currency AND o."accountId" = i."accountId"
                AND i.status = 'PAID' AND p.status = 'COMPLETED'
                AND i."paidAmount" = i.total - i."withholdingAmount" - i."creditedAmount" AND i."pendingChequeAmount" = 0
              GROUP BY i.id
              HAVING BOOL_AND(p.currency = i.currency AND p.amount > 0) AND SUM(p.amount) = i."paidAmount"
            ) cleared
            GROUP BY cleared.currency
          `,
          prisma.quote.findMany({
            where: { tenantId, dealId, voidedAt: null, status: { in: ['ACCEPTED', 'CONVERTED', 'SIGNED'] } },
            select: { id: true, currency: true, marginTotal: true }, take: 2,
          }),
        ]);
        return reply.send({ success: true, data: {
          dealId,
          settled: Object.fromEntries(receipts.map(r => [r.currency, new Money(r.amount).toFixed(precision(r.currency))])),
          quote: quotes.length === 1 ? quotes[0] : null,
        } });
      });

      r.get('/internal/rates/currencies', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: request.id } });
        }
        const rows = await prisma.currency.findMany({
          where: { tenantId },
          orderBy: [{ isBase: 'desc' }, { code: 'asc' }],
        });
        return reply.send({ success: true, data: rows });
      });

      r.get('/internal/rates/exchange-rates', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: request.id } });
        }
        const rows = await prisma.exchangeRate.findMany({
          where: { tenantId },
          orderBy: { effectiveFrom: 'desc' },
        });
        return reply.send({ success: true, data: rows });
      });
    },
    // Finance mounts every route under /api/v1; the internal prefix is part of the
    // path above so the mesh calls /api/v1/internal/rates/* like the other
    // internal surfaces.
    { prefix: '/api/v1' }
  );
}
