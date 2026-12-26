import { createHash } from 'node:crypto';
import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import { z } from 'zod';
import type { CampaignPrisma } from '../prisma.js';
import { totals } from './attribution-allocation.js';

const currencies = new Set(Intl.supportedValuesOf('currency'));

export const Expense = z.object({
  reference: z.string().trim().min(1).max(100),
  incurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(day =>
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day &&
    day <= new Date().toISOString().slice(0, 10), 'Choose a valid date through today (UTC)'),
  amount: z.string().regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/).refine(s => /[1-9]/.test(s), 'Enter a positive amount'),
  currency: z.string().refine(code => currencies.has(code), 'Choose a supported currency'),
}).strict().refine(input => {
  if (!currencies.has(input.currency)) return false;
  const digits = new Intl.NumberFormat('en', { style:'currency', currency:input.currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return (input.amount.split('.')[1]?.length ?? 0) <= digits;
}, 'Too many decimal places for the currency');

export const Reversal = z.object({
  reverse: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(200),
}).strict();

type Entry = z.infer<typeof Expense>;
type VoidEntry = z.infer<typeof Reversal>;
const types = ['expense.recorded','expense.reversed'] as const;
const digest = (...parts:string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// One immutable expense per supplier/document/line reference. Corrections are
// separate events so two requests cannot post or reverse a cost twice.
export async function postExpense(db: CampaignPrisma, tenantId: string, campaignId: string, actorId: string,
  input: Entry | VoidEntry) {
  if (!actorId) throw new BusinessRuleError('Sign in to record expenses');
  const reversing = 'reverse' in input;
  const type = reversing ? types[1] : types[0];
  const key = reversing ? input.reverse : input.reference.normalize('NFKC').toUpperCase();
  const id = digest(tenantId, campaignId, type, key);
  return db.$transaction(async tx => {
    const campaign = await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM "Campaign" WHERE "tenantId"=${tenantId}
      AND id=${campaignId} AND "deletedAt" IS NULL FOR UPDATE`;
    if (!campaign.length) throw new NotFoundError('Campaign');
    if (reversing && !await tx.campaignEvent.findFirst({ where: { tenantId, campaignId, id: input.reverse, type: types[0] } }))
      throw new NotFoundError('Expense');
    const existing = await tx.campaignEvent.findFirst({ where: { tenantId, campaignId, type, id } });
    if (existing) {
      const prior = existing.data as Record<string,unknown>;
      if (!Object.entries(input).every(([field,value]) => prior[field] === value) || prior.actorId !== actorId)
        throw new BusinessRuleError('Reference already recorded. Refresh expenses before making a correction.');
      return { id, repeated: true };
    }
    await tx.campaignEvent.create({ data: { id, tenantId, campaignId, type, data: { ...input, actorId } } });
    return { id, repeated: false };
  });
}

export async function expenses(db: CampaignPrisma, tenantId:string, campaignId?:string) {
  const rows = await db.campaignEvent.findMany({
    where:{ tenantId, ...(campaignId ? { campaignId } : {}), type: { in: [...types] } },
    select:{ id:true, campaignId:true, type:true, data:true, createdAt:true },
    orderBy:[{ createdAt:'desc' }, { id:'asc' }],
  });
  const reversals = new Map(rows.filter(r => r.type === types[1]).map(r => {
    const reversal = r.data as VoidEntry;
    return [reversal.reverse, reversal.reason];
  }));
  const grouped = new Map<string,Array<Entry & { id:string; reversalReason:string | null }>>();
  for (const row of rows) {
    if (row.type !== types[0]) continue;
    const { amount, currency, incurredOn, reference } = row.data as Entry;
    const group = grouped.get(row.campaignId) ?? [];
    group.push({ id: row.id, amount, currency, incurredOn, reference, reversalReason: reversals.get(row.id) ?? null });
    grouped.set(row.campaignId, group);
  }
  return grouped;
}

// Report a revenue-based return by currency. Never mix currencies or substitute
// budget for actual expenses. Missing expense evidence has no rate of return.
export function performance(revenue:Record<string,string>, entries: Array<Entry & { reversalReason:string | null }>, incomplete=false) {
  const spend = totals(entries.filter(row => !row.reversalReason)).byCurrency;
  return Object.keys(spend).sort().map(currency => {
    const cost = spend[currency]!;
    // A legacy receipt has no reconstructible path, so it could affect any
    // campaign. Do not display a definitive loss from partial evidence.
    if (incomplete || (revenue[currency] === undefined && Object.keys(revenue).length > 0)) {
      return { currency, cost, credited:null, net:null, roiPercent:null };
    }
    const credited = revenue[currency] ?? '0';
    const scale = Math.max(cost.split('.')[1]?.length ?? 0, credited.split('.')[1]?.length ?? 0);
    const units = (value:string) => {
      const [integer, fraction=''] = value.split('.');
      return BigInt(integer + fraction.padEnd(scale,'0'));
    };
    const paid = units(cost);
    const delta = units(credited) - paid;
    const absolute = delta < 0n ? -delta : delta;
    const bps = (absolute * 10000n + paid / 2n) / paid;
    const signed = (value: bigint, digits: number) => {
      const text = value.toString().padStart(digits+1,'0');
      return (delta < 0n && value !== 0n ? '-' : '') + (digits ? text.slice(0,-digits) + '.' + text.slice(-digits) : text);
    };
    return { currency, cost, credited, net: signed(absolute,scale), roiPercent: signed(bps,2) };
  });
}
