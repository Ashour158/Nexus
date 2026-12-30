import { BusinessRuleError, ValidationError } from '@nexus/service-utils';
import type { Prisma, QuoteNumberConfig } from '../../../../node_modules/.prisma/finance-client/index.js';

type Tx = Prisma.TransactionClient;
type Series = { stem: string; padding: number };
const maxSequence = 2_147_483_646; // Leave room to persist the next counter.

// Ordinary, copied and renewal quotes share the unique (tenantId, quoteNumber)
// register. Serialize them and admin edits on one row until the quote commits.
function lockQuoteNumbering(tx: Tx, tenantId: string) {
  return tx.quoteNumberConfig.upsert({
    where: { tenantId }, create: { tenantId }, update: { nextSequence: { increment: 0 } },
  });
}

function sequenceFloor(cfg: QuoteNumberConfig, year: number) {
  return cfg.resetYearly && cfg.includeYear && cfg.lastYear != null && cfg.lastYear !== year
    ? 1 : cfg.nextSequence;
}

function ordinary(cfg: QuoteNumberConfig, year: number): Series {
  const stem = [cfg.prefix, ...(cfg.includeYear ? [year] : []), ''].join(cfg.separator);
  return { stem, padding: cfg.padding };
}

function reference(series: Series, sequence: number) {
  return series.stem + String(sequence).padStart(series.padding, '0');
}

// Existing tenants can already have a renewal counter ahead of the ordinary
// series. Preview, configuration and allocation must use the same lower bound.
async function plan(tx: Tx, cfg: QuoteNumberConfig, year: number, isRenewal: boolean) {
  const regular = ordinary(cfg, year);
  const renewal = { stem: 'REN-' + year + '-', padding: 6 };
  const shared = regular.stem === renewal.stem && regular.padding === renewal.padding;
  const useRegular = !isRenewal || shared;
  const useRenewal = isRenewal || shared;
  const key = { tenantId: cfg.tenantId, entity: 'renewal-quote', period: String(year) };
  const prior = useRenewal ? await tx.documentSequence.findUnique({
    where: { tenantId_entity_period: key },
  }) : null;
  const start = Math.max(useRegular ? sequenceFloor(cfg, year) : 1, prior?.nextSequence ?? 1);
  return { series: isRenewal ? renewal : regular, start, useRegular, useRenewal, key };
}

type Changes = Partial<Pick<QuoteNumberConfig,
  'prefix' | 'separator' | 'includeYear' | 'resetYearly' | 'padding' | 'nextSequence'>>;

export async function configureQuoteNumbering(tx: Tx, tenantId: string, changes: Changes) {
  const current = await lockQuoteNumbering(tx, tenantId);
  const year = new Date().getUTCFullYear();
  const next = { ...current, ...changes };
  if (next.resetYearly && !next.includeYear) {
    throw new ValidationError('Include the year or disable annual reset.');
  }
  const { start, series } = await plan(tx, { ...next, nextSequence: sequenceFloor(current, year), lastYear: year }, year, false);
  const nextSequence = changes.nextSequence ?? start;
  if (nextSequence < start || nextSequence > maxSequence) return null;
  const quoteNumber = reference(series, nextSequence);
  if (await tx.quote.findFirst({ where: { tenantId, quoteNumber }, select: { id: true } })) return null;
  return tx.quoteNumberConfig.update({
    where: { tenantId }, data: { ...changes, nextSequence, lastYear: year },
  });
}

// Never filter by status or archivedAt. Probe the unique index in batches when
// a historic import has occupied a contiguous range ahead of the counter.
async function available(tx: Tx, tenantId: string, series: Series, start: number) {
  let sequence = start;
  let batch = 1;
  while (sequence <= maxSequence) {
    const size = Math.min(batch, maxSequence - sequence + 1);
    const numbers = Array.from({ length: size }, (_, i) => reference(series, sequence + i));
    const occupied = new Set((await tx.quote.findMany({
      where: { tenantId, quoteNumber: { in: numbers } }, select: { quoteNumber: true },
    })).map(row => row.quoteNumber));
    const free = numbers.findIndex(number => !occupied.has(number));
    if (free >= 0) return sequence + free;
    sequence += size;
    batch = Math.min(batch * 64, 2048);
  }
  throw new BusinessRuleError('Quote number range exhausted. Review numbering settings.');
}

export async function allocateQuoteNumber(tx: Tx, tenantId: string, renewalYear?: number) {
  const cfg = await lockQuoteNumbering(tx, tenantId);
  const year = renewalYear ?? new Date().getUTCFullYear();
  const { start, series, key, useRenewal, useRegular } = await plan(tx, cfg, year, renewalYear !== undefined);
  const sequence = await available(tx, tenantId, series, start);
  const nextSequence = sequence + 1;
  if (useRegular) await tx.quoteNumberConfig.update({
    where: { tenantId }, data: { nextSequence, lastYear: year },
  });
  if (useRenewal) await tx.documentSequence.upsert({
    where: { tenantId_entity_period: key }, create: { ...key, nextSequence }, update: { nextSequence },
  });
  return reference(series, sequence);
}

// Admin-only read. Report holes, including deliberate jumps and custom starts,
// without materializing every possible number or modifying historical records.
export async function numberingOverview(tx: Tx, tenantId: string) {
  const cfg = await lockQuoteNumbering(tx, tenantId);
  const year = new Date().getUTCFullYear();
  const { start, series } = await plan(tx, cfg, year, false);
  const nextSequence = await available(tx, tenantId, series, start);
  const gaps = await tx.$queryRaw<{ first: number; last: number }[]>`
    WITH suffixes AS (
      SELECT substr("quoteNumber", char_length(${series.stem}) + 1) AS suffix
      FROM "Quote" WHERE "tenantId" = ${tenantId} AND starts_with("quoteNumber", ${series.stem})
    ), parsed AS (
      SELECT suffix, CASE WHEN suffix ~ '^[0-9]{1,10}$' THEN suffix::bigint END AS n FROM suffixes
    ), issued AS (
      SELECT n FROM parsed WHERE n BETWEEN 1 AND ${nextSequence} - 1
        AND suffix = lpad(n::text, greatest(length(n::text), ${series.padding}::int), '0')
      UNION ALL SELECT ${nextSequence}::bigint
    ), ranges AS (
      SELECT lag(n, 1, 0::bigint) OVER (ORDER BY n) + 1 AS first, n - 1 AS last FROM issued
    )
    SELECT first::int, last::int FROM ranges WHERE first <= last ORDER BY first LIMIT 11
  `;
  return { ...cfg, nextSequence, lastYear: year, gaps: gaps.slice(0, 10), moreGaps: gaps.length > 10 };
}
