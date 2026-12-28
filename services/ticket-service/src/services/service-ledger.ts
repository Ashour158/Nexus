import { z } from 'zod';
import { NexusError, ValidationError } from '@nexus/service-utils';
import type { TicketPrisma } from '../prisma.js';
import type { TicketServiceEntry } from '../../../../node_modules/.prisma/ticket-client/index.js';

const currencies = new Set(Intl.supportedValuesOf('currency'));
const digits = (currency: string) => new Intl.NumberFormat('en', {
  style: 'currency', currency,
}).resolvedOptions().maximumFractionDigits ?? 2;

const posted = {
  category: z.enum(['LABOR', 'PARTS', 'TRAVEL', 'VENDOR', 'OTHER', 'REVENUE']),
  sourceLine: z.string().trim().toUpperCase().min(3).max(120).regex(/^[A-Z0-9][A-Z0-9_.:/#-]*$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,3})?$/),
};
const validMoney = (row: { amount: string; currency: string }) => currencies.has(row.currency) && /[1-9]/.test(row.amount)
  && (row.amount.split('.')[1]?.length ?? 0) <= digits(row.currency);
const authorizationSchema = z.object({
  ...posted,
  serviceCaseRef: z.string().trim().min(3).max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/#-]*$/),
  verified: z.literal(true),
}).strict().refine(row => validMoney(row) && /^DESK:.{3,}$/.test(row.sourceLine));

export const entrySchema = z.union([
  z.object({
    ...posted, requestId: z.string().uuid(), workAuthorizationId: z.string().cuid().optional(),
  }).strict().refine(row => validMoney(row) && row.sourceLine.startsWith('DESK:') === Boolean(row.workAuthorizationId)),
  z.object({
    requestId: z.string().uuid(), reversalOfId: z.string().cuid(), reason: z.string().trim().min(3).max(250),
  }).strict(),
]);

type Entry = z.infer<typeof entrySchema>;
type Amount = Pick<TicketServiceEntry, 'currency' | 'category'> & { amount: string; sign: 1 | -1 };
const units = (amount: string) => {
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(3, '0'));
};
function money(value: bigint, currency: string) {
  const abs = value < 0n ? -value : value;
  const decimal = (abs % 1000n).toString().padStart(3, '0').slice(0, digits(currency));
  return (value < 0n ? '-' : '') + String(abs / 1000n) + (decimal ? '.' + decimal : '');
}

export function summarizeEntries(lines: Amount[]) {
  const buckets = new Map<string, { costs: bigint; revenue: bigint }>();
  for (const line of lines) {
    const row = buckets.get(line.currency) ?? { costs: 0n, revenue: 0n };
    row[line.category === 'REVENUE' ? 'revenue' : 'costs'] += units(line.amount) * BigInt(line.sign);
    buckets.set(line.currency, row);
  }
  return [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([currency, totals]) => ({
    currency, costs: money(totals.costs, currency), revenue: money(totals.revenue, currency),
    contribution: totals.revenue > 0n && totals.costs > 0n ? money(totals.revenue - totals.costs, currency) : null,
  }));
}

// Net each cost category after reversals, over the full ticket. Keep margin
// arithmetic in integer units through the final rounding to basis points.
export function serviceBreakdown(lines: Amount[]) {
  const categories = new Map<string, Map<string, bigint>>();
  for (const row of lines) {
    const bucket = categories.get(row.currency) ?? new Map<string, bigint>();
    bucket.set(row.category, (bucket.get(row.category) ?? 0n) + units(row.amount) * BigInt(row.sign));
    categories.set(row.currency, bucket);
  }
  return [...categories].sort(([a], [b]) => a.localeCompare(b)).map(([currency, bucket]) => {
    const revenue = bucket.get('REVENUE') ?? 0n;
    bucket.delete('REVENUE');
    const costs = [...bucket.values()].reduce((a, b) => a + b, 0n);
    let marginPercent: string | null = null;
    if (revenue > 0n && costs > 0n) {
      const delta = revenue - costs;
      const bps = ((delta < 0n ? -delta : delta) * 10000n + revenue / 2n) / revenue;
      marginPercent = (delta < 0n && bps ? '-' : '') + String(bps / 100n) + '.' + String(bps % 100n).padStart(2, '0');
    }
    const costLines = [...bucket].sort(([a], [b]) => a.localeCompare(b))
      .map(([category, value]) => ({ category, amount: money(value, currency) }));
    return { currency, marginPercent, costLines };
  });
}

function conflict(): never {
  throw new NexusError('CONFLICT', 'Reference already posted, entry already reversed or request changed. Check the ledger.', 409);
}
function unavailable(): never {
  throw new NexusError('NOT_FOUND', 'Ticket or service entry unavailable.', 404);
}

export function createServiceLedger(prisma: TicketPrisma) {
  return {
    async authorizeServiceWork(tenantId: string, ticketId: string, actorId: string, body: unknown) {
      const input = authorizationSchema.safeParse(body);
      if (!input.success) throw new ValidationError('Verify the Desk case, source line and posted amount.', input.error.flatten());
      const { verified: _verified, ...line } = input.data;
      return prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Ticket"
          WHERE "tenantId" = ${tenantId} AND id = ${ticketId} AND "deletedAt" IS NULL FOR UPDATE`;
        if (!rows.length) return unavailable();
        const where = { tenantId, sourceLine: line.sourceLine };
        const prior = await tx.serviceWorkAuthorization.findFirst({ where });
        if (prior) {
          if (prior.ticketId !== ticketId || prior.serviceCaseRef !== line.serviceCaseRef || prior.verifiedById !== actorId
            || prior.currency !== line.currency || !prior.amount.eq(line.amount) || prior.category !== line.category) return conflict();
          return { id: prior.id, replay: true };
        }
        if (await tx.ticketServiceEntry.findFirst({ where })) return conflict();
        const grant = await tx.serviceWorkAuthorization.create({
          data: { ...line, tenantId, ticketId, verifiedById: actorId },
        });
        return { id: grant.id, replay: false };
      }).catch((err: unknown) => {
        if ((err as { code?: string }).code === 'P2002') return conflict();
        throw err;
      });
    },

    async recordServiceEntry(tenantId: string, ticketId: string, actorId: string, body: unknown) {
      const input = entrySchema.safeParse(body);
      if (!input.success) throw new ValidationError('Check the source line, currency, positive amount and decimal places.', input.error.flatten());
      const action: Entry = input.data;
      return prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Ticket"
          WHERE "tenantId" = ${tenantId} AND id = ${ticketId} AND "deletedAt" IS NULL FOR UPDATE`;
        if (!rows.length) return unavailable();
        const { requestId } = action;
        const prior = await tx.ticketServiceEntry.findFirst({ where: { tenantId, requestId } });
        if (prior) {
          const same = 'reversalOfId' in action
            ? prior.reversalOfId === action.reversalOfId && prior.reason === action.reason
            : prior.sourceLine === action.sourceLine && prior.amount.eq(action.amount)
              && prior.workAuthorizationId === (action.workAuthorizationId ?? null)
              && prior.category === action.category && prior.currency === action.currency;
          if (!same || prior.actorId !== actorId || prior.ticketId !== ticketId) return conflict();
          return { id: prior.id, replay: true };
        }
        let data;
        if ('reversalOfId' in action) {
          const original = await tx.ticketServiceEntry.findFirst({
            where: { tenantId, ticketId, id: action.reversalOfId, reversalOfId: null },
          });
          if (!original) return unavailable();
          data = { ...action, amount: original.amount, currency: original.currency, category: original.category };
        } else {
          if (action.workAuthorizationId) {
            const grant = await tx.serviceWorkAuthorization.findFirst({
              where: { tenantId, ticketId, id: action.workAuthorizationId, sourceLine: action.sourceLine },
            });
            if (!grant) return unavailable();
            if (grant.category !== action.category || grant.currency !== action.currency || !grant.amount.eq(action.amount)) {
              return conflict();
            }
          }
          data = action;
        }
        const entry = await tx.ticketServiceEntry.create({ data: { ...data, tenantId, ticketId, actorId } });
        return { id: entry.id, replay: false };
      }).catch((err: unknown) => {
        if ((err as { code?: string }).code === 'P2002') return conflict();
        throw err;
      });
    },

    async serviceLedger(tenantId: string, ticketId: string, page: number) {
      return prisma.$transaction(async tx => {
        const ticket = await tx.ticket.findFirst({ where: { tenantId, id: ticketId, deletedAt: null }, select: { id: true } });
        if (!ticket) return unavailable();
        const where = { tenantId, ticketId };
        const amounts: Amount[] = [];
        for (const sign of [1, -1] as const) {
          const grouped = await tx.ticketServiceEntry.groupBy({
            by: ['currency', 'category'], where: { ...where, reversalOfId: sign === 1 ? null : { not: null } },
            _sum: { amount: true },
          });
          for (const group of grouped) {
            amounts.push({ currency: group.currency, category: group.category, sign, amount: group._sum.amount!.toFixed(3) });
          }
        }
        // Reversal rows intentionally have no authorization. Drop each canceled
        // pair together so the original work retains its correct attribution.
        const bySource = [];
        for (const source of ['CRM', 'DESK'] as const) {
          const grouped = await tx.ticketServiceEntry.groupBy({
            by: ['currency', 'category'], where: { ...where, reversalOfId: null, reversal: null,
              workAuthorizationId: source === 'DESK' ? { not: null } : null },
            _sum: { amount: true },
          });
          const lines = grouped.map(group => ({ currency: group.currency, category: group.category,
            sign: 1 as const, amount: group._sum.amount!.toFixed(3) }));
          const detail = serviceBreakdown(lines);
          for (const row of summarizeEntries(lines)) {
            const costs = detail.find(item => item.currency === row.currency)!;
            const labor = costs.costLines.find(item => item.category === 'LABOR')?.amount ?? null;
            bySource.push({ source, ...row, labor, marginPercent: costs.marginPercent });
          }
        }
        const entries = await tx.ticketServiceEntry.findMany({
          where, skip: (page - 1) * 25, take: 26, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, actorId: true, category: true, currency: true, amount: true, sourceLine: true,
            workAuthorization: { select: { serviceCaseRef: true, verifiedById: true, verifiedAt: true } },
            createdAt: true, reason: true, reversal: { select: { id: true } }, reversalOf: { select: { sourceLine: true } } },
        });
        return { bySource, totals: summarizeEntries(amounts), breakdown: serviceBreakdown(amounts), hasMore: entries.length > 25, entries: entries.slice(0, 25).map(row => ({
          id: row.id, actorId: row.actorId, category: row.category, currency: row.currency, amount: row.amount.toFixed(digits(row.currency)),
          workAuthorization: row.workAuthorization,
          sourceLine: row.sourceLine ?? row.reversalOf?.sourceLine, reason: row.reason, reversed: !!row.reversal, createdAt: row.createdAt,
        })) };
      }, { isolationLevel: 'RepeatableRead' });
    },
  };
}
