/**
 * Pure ROLLUP_SUMMARY compute helper (v2.0 Day 5).
 *
 * A rollup field aggregates a child/related record set (COUNT / SUM / MIN / MAX
 * / AVG of a child field, with optional equality or comparison filters).
 * Uses exact scaled BigInt arithmetic (6 decimal places) for SUM and AVG so
 * monetary rollups never accumulate binary floating-point drift. Pure + total:
 * never throws.
 */

import type { RollupConfig } from './field-config.js';

export interface RollupResult {
  function: RollupConfig['function'];
  field: string | null;
  value: number | null;
  count: number;
}

export interface RollupDefinitionInput {
  apiKey: string;
  config: RollupConfig;
}

const SCALE_DIGITS = 6;
const SCALE_FACTOR = 10n ** BigInt(SCALE_DIGITS);

/** Coerce a value to a finite number, or null if it isn't one. */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Convert a finite JS number to a 6-decimal-place scaled BigInt for exact summation. */
function toScaledBigInt(n: number): bigint {
  if (Math.abs(n) >= 1e21) return BigInt(n) * SCALE_FACTOR;
  const fixed = n.toFixed(SCALE_DIGITS);
  const negative = fixed.startsWith('-');
  const unsigned = negative ? fixed.slice(1) : fixed;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const combined = BigInt(intPart) * SCALE_FACTOR + BigInt(fracPart.padEnd(SCALE_DIGITS, '0'));
  return negative ? -combined : combined;
}

function fromScaledBigInt(scaled: bigint): number {
  return Number(scaled) / Number(SCALE_FACTOR);
}

function sumExact(nums: number[]): number {
  let total = 0n;
  for (const n of nums) {
    total += toScaledBigInt(n);
  }
  return fromScaledBigInt(total);
}

/**
 * Filter matcher supporting both plain equality (`{ status: 'WON' }`) and
 * structured operators (`{ amount: { gte: 1000 }, stage: { in: ['WON', 'CLOSED'] }, status: { ne: 'VOID' } }`).
 */
export function matchesFilter(row: Record<string, unknown>, filter?: Record<string, unknown>): boolean {
  if (!filter) return true;
  for (const [k, expected] of Object.entries(filter)) {
    const actual = row[k];

    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      const ops = expected as Record<string, unknown>;
      if ('eq' in ops && String(actual ?? '') !== String(ops.eq ?? '')) return false;
      if ('ne' in ops && String(actual ?? '') === String(ops.ne ?? '')) return false;
      if ('in' in ops && Array.isArray(ops.in)) {
        const list = ops.in.map((v) => String(v ?? ''));
        if (!list.includes(String(actual ?? ''))) return false;
      }
      const numActual = toNumber(actual);
      if ('gt' in ops) {
        const rhs = toNumber(ops.gt);
        if (numActual === null || rhs === null || !(numActual > rhs)) return false;
      }
      if ('gte' in ops) {
        const rhs = toNumber(ops.gte);
        if (numActual === null || rhs === null || !(numActual >= rhs)) return false;
      }
      if ('lt' in ops) {
        const rhs = toNumber(ops.lt);
        if (numActual === null || rhs === null || !(numActual < rhs)) return false;
      }
      if ('lte' in ops) {
        const rhs = toNumber(ops.lte);
        if (numActual === null || rhs === null || !(numActual <= rhs)) return false;
      }
      continue;
    }

    if (actual === expected) continue;
    if (String(actual ?? '') !== String(expected ?? '')) return false;
  }
  return true;
}

/**
 * Compute a rollup aggregate over `rows` (child records). For COUNT the child
 * field is irrelevant (rows matching the filter are counted). For the numeric
 * aggregates, non-numeric / missing child-field values are skipped.
 */
export function computeRollup(config: RollupConfig, rows: Array<Record<string, unknown>>): RollupResult {
  const filtered = Array.isArray(rows)
    ? rows.filter((r) => r && typeof r === 'object' && matchesFilter(r, config.filter))
    : [];

  if (config.function === 'COUNT') {
    return { function: 'COUNT', field: null, value: filtered.length, count: filtered.length };
  }

  const field = config.childField ?? null;
  const nums: number[] = [];
  if (field) {
    for (const row of filtered) {
      const n = toNumber(row[field]);
      if (n !== null) nums.push(n);
    }
  }

  let value: number | null = null;
  switch (config.function) {
    case 'SUM':
      value = sumExact(nums);
      break;
    case 'MIN':
      value = nums.length ? Math.min(...nums) : null;
      break;
    case 'MAX':
      value = nums.length ? Math.max(...nums) : null;
      break;
    case 'AVG':
      value = nums.length ? Number((sumExact(nums) / nums.length).toFixed(SCALE_DIGITS)) : null;
      break;
    default:
      value = null;
  }

  return { function: config.function, field, value, count: nums.length };
}

/** Compute a rollup directly from a list of pre-extracted numeric values. */
export function computeRollupFromValues(config: RollupConfig, values: number[]): RollupResult {
  const nums = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (config.function === 'COUNT') {
    return { function: 'COUNT', field: config.childField ?? null, value: nums.length, count: nums.length };
  }
  let value: number | null = null;
  switch (config.function) {
    case 'SUM':
      value = sumExact(nums);
      break;
    case 'MIN':
      value = nums.length ? Math.min(...nums) : null;
      break;
    case 'MAX':
      value = nums.length ? Math.max(...nums) : null;
      break;
    case 'AVG':
      value = nums.length ? Number((sumExact(nums) / nums.length).toFixed(SCALE_DIGITS)) : null;
      break;
    default:
      value = null;
  }
  return { function: config.function, field: config.childField ?? null, value, count: nums.length };
}

/**
 * Evaluate all Rollup Summary Field definitions for a parent record (e.g. Account
 * or Deal) in one deterministic pass keyed by child entity name.
 */
export function evaluateRollupsBatch(
  definitions: RollupDefinitionInput[],
  rowsByChildModule: Record<string, Array<Record<string, unknown>>>
): Record<string, RollupResult> {
  const out: Record<string, RollupResult> = {};
  for (const def of definitions) {
    const childKey = def.config.childModule ?? '';
    const rows =
      rowsByChildModule[childKey] ??
      rowsByChildModule[childKey.toLowerCase()] ??
      rowsByChildModule[childKey.toUpperCase()] ??
      [];
    out[def.apiKey] = computeRollup(def.config, rows);
  }
  return out;
}
