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

export const reviewSchema = z.object({
  entryId: z.string().cuid(),
  shiftLine: posted.sourceLine,
  rateReference: posted.sourceLine,
  overheadPolicy: posted.sourceLine,
  workDate: z.string().date().refine(value => value <= new Date().toISOString().slice(0, 10)),
  minutes: z.number().int().min(1).max(1440),
  hourlyRate: posted.amount.refine(value => /[1-9]/.test(value)),
  currency: posted.currency,
  overheadBps: z.number().int().min(0).max(1_000_000),
  verified: z.literal(true),
}).strict();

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

// Round once at the currency boundary for labor, then allocate overhead
// against that posted cost. The calculated amounts never generate an invoice.
export function laborAllocation(row: Pick<z.infer<typeof reviewSchema>, 'currency' | 'minutes' | 'hourlyRate' | 'overheadBps'>) {
  const minorDigits = digits(row.currency);
  const scale = 10n ** BigInt(3 - minorDigits);
  const round = (n: bigint, divisor: bigint) => (n + divisor * scale / 2n) / (divisor * scale) * scale;
  const labor = round(units(row.hourlyRate) * BigInt(row.minutes), 60n);
  const overhead = round(labor * BigInt(row.overheadBps), 10000n);
  return { labor: money(labor, row.currency), overheadAmount: money(overhead, row.currency), minorDigits };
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

    async reviewServiceLabor(tenantId: string, ticketId: string, reviewerId: string, body: unknown) {
      const parsed = reviewSchema.safeParse(body);
      if (!parsed.success) throw new ValidationError('Check work date, source references, minutes, rate and overhead.', parsed.error.flatten());
      const { verified: _verified, ...input } = parsed.data;
      return prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Ticket"
          WHERE "tenantId" = ${tenantId} AND id = ${ticketId} AND "deletedAt" IS NULL FOR UPDATE`;
        if (!rows.length) return unavailable();
        const entry = await tx.ticketServiceEntry.findFirst({
          where: { tenantId, ticketId, id: input.entryId, category: 'LABOR', reversalOfId: null, reversal: null },
          include: { workAuthorization: true, laborReview: true },
        });
        if (!entry) return unavailable();
        if (entry.actorId === reviewerId || entry.workAuthorization?.verifiedById === reviewerId) {
          throw new NexusError('FORBIDDEN', 'A different finance reviewer must verify labor and overhead.', 403);
        }
        if (input.currency !== entry.currency) return conflict();
        const { labor, overheadAmount, minorDigits } = laborAllocation(input);
        if (!entry.amount.eq(labor)) {
          throw new ValidationError('The shift minutes and hourly rate do not reconcile to the posted labor amount.');
        }
        const prior = entry.laborReview;
        if (prior) {
          if (prior.reviewerId !== reviewerId || prior.shiftLine !== input.shiftLine
            || prior.rateReference !== input.rateReference || prior.overheadPolicy !== input.overheadPolicy
            || prior.workDate !== input.workDate || prior.minutes !== input.minutes
            || !prior.hourlyRate.eq(input.hourlyRate) || prior.overheadBps !== input.overheadBps) return conflict();
          return { id: prior.id, replay: true };
        }
        const review = await tx.serviceLaborReview.create({
          data: { ...input, tenantId, ticketId, reviewerId, overheadAmount, minorDigits },
        });
        return { id: review.id, replay: false };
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
        const activeLabor = await tx.ticketServiceEntry.groupBy({
          by: ['currency'], where: { ...where, category: 'LABOR', reversal: null, reversalOfId: null }, _count: true,
        });
        const approved = await tx.serviceLaborReview.groupBy({
          by: ['currency'], where: { ...where, entry: { ...where, reversal: null } },
          _count: true, _sum: { overheadAmount: true },
        });
        const totals = summarizeEntries(amounts);
        const allocations = totals.map(row => {
          const currency = row.currency;
          const lines = activeLabor.find(c => c.currency === currency)?._count ?? 0;
          const approval = approved.find(c => c.currency === currency);
          const reviewed = approval?._count ?? 0;
          const overhead = lines > 0 && lines === reviewed && approval?._sum.overheadAmount
            ? units(approval._sum.overheadAmount.toFixed(3)) : null;
          return { currency, reviewed, lines, overhead: overhead === null ? null : money(overhead, currency),
            afterOverhead: row.contribution !== null && overhead !== null
              ? money(units(row.contribution) - overhead, currency) : null };
        });
        const entries = await tx.ticketServiceEntry.findMany({
          where, skip: (page - 1) * 25, take: 26, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, actorId: true, category: true, currency: true, amount: true, sourceLine: true,
            laborReview: { select: { shiftLine: true, rateReference: true, workDate: true, minutes: true,
              overheadPolicy: true, overheadBps: true, overheadAmount: true, reviewerId: true, reviewedAt: true } },
            workAuthorization: { select: { serviceCaseRef: true, verifiedById: true, verifiedAt: true } },
            createdAt: true, reason: true, reversal: { select: { id: true } }, reversalOf: { select: { sourceLine: true } } },
        });
        return { bySource, allocations, totals, breakdown: serviceBreakdown(amounts), hasMore: entries.length > 25, entries: entries.slice(0, 25).map(row => ({
          id: row.id, actorId: row.actorId, category: row.category, currency: row.currency, amount: row.amount.toFixed(digits(row.currency)),
          laborReview: row.laborReview && { ...row.laborReview,
            overheadAmount: row.laborReview.overheadAmount.toFixed(digits(row.currency)) },
          workAuthorization: row.workAuthorization,
          sourceLine: row.sourceLine ?? row.reversalOf?.sourceLine, reason: row.reason, reversed: !!row.reversal, createdAt: row.createdAt,
        })) };
      }, { isolationLevel: 'RepeatableRead' });
    },
  };
}
