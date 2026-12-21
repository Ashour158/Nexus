import { Decimal } from 'decimal.js';
import { roundMoney as round, toDecimal, type MoneyInput } from '../lib/money.js';

/**
 * Tax engine integration point — blueprint task "add a tax engine integration
 * point (pluggable for jurisdiction)".
 *
 * The pricing engine used to stamp every line with one flat tenant rate and
 * multiply the line total by it. That is wrong in three ways that show up on a
 * real invoice:
 *
 *   1. Jurisdiction. Two lines of the same quote can fall under different rates
 *      (a standard-rated service and a zero-rated export), and the rate depends
 *      on where the customer is, not on a single tenant default.
 *   2. Rounding. `total * rate` produces fractions of a cent that were stored as
 *      `Decimal(18,2)` and silently truncated on write, so the printed lines no
 *      longer added up to the printed total.
 *   3. Inclusive pricing. When prices are quoted tax-inclusive the tax is
 *      *inside* the price and must be backed out, not added on top.
 *
 * This module is the seam: a `TaxProvider` port, a rule-table implementation for
 * jurisdiction + product tax class, and one shared calculator that owns the
 * rounding and the net/tax/gross reconciliation. Swap the provider for a
 * commercial tax service and nothing above this line changes.
 */

export type TaxMode = 'EXCLUSIVE' | 'INCLUSIVE';

export interface TaxRule {
  /** `'*'` (fallback), ISO country (`'EG'`), or a region code (`'EG-CAIRO'`). */
  jurisdiction: string;
  /** Product tax class — matches `Product.taxCode`, `'STANDARD'`, or `'EXEMPT'`. */
  productTaxClass: string;
  /** Percentage, e.g. 14 for 14% VAT. */
  rate: number;
  /** Printed label, e.g. `'VAT'`. */
  name: string;
  mode?: TaxMode;
  /** ISO date; the latest rule in force at the quote date wins. */
  effectiveFrom?: string;
  effectiveTo?: string;
}

export interface TaxLineInput {
  /** Caller's key (usually the product id) echoed back on the result line. */
  key?: string;
  productTaxClass?: string;
  taxable: boolean;
  /** Line amount: net of tax when EXCLUSIVE, tax-inclusive when INCLUSIVE. */
  amount: MoneyInput;
}

export interface TaxLineResult {
  key?: string;
  taxName: string;
  /** Percent as printed on the document (0 for exempt lines). */
  taxPercent: number;
  net: number;
  tax: number;
  gross: number;
  rule?: TaxRule;
}

export interface TaxBreakdownEntry {
  name: string;
  rate: number;
  amount: number;
}

export interface TaxComputation {
  provider: string;
  mode: TaxMode;
  jurisdiction: string;
  lines: TaxLineResult[];
  /** Sum of line net amounts. */
  subtotal: number;
  taxTotal: number;
  /** `subtotal + taxTotal`, reconciled to the cent. */
  total: number;
  breakdown: TaxBreakdownEntry[];
  warnings: string[];
}

export interface TaxRequest {
  tenantId?: string;
  /** Where the supply is taxed — usually the customer's country/region. */
  jurisdiction: string;
  mode?: TaxMode;
  currency?: string;
  at?: Date;
  lines: TaxLineInput[];
}

export interface TaxProvider {
  readonly name: string;
  compute(request: TaxRequest): TaxComputation | Promise<TaxComputation>;
}

/**
 * A provider that answers synchronously — the shape of both built-ins. Kept
 * separate so callers of a local provider do not have to await a promise that is
 * never pending, while `TaxProvider` stays open to a remote tax service.
 */
export interface SyncTaxProvider {
  readonly name: string;
  compute(request: TaxRequest): TaxComputation;
}

const DEFAULT_CLASS = 'STANDARD';

function withinWindow(rule: TaxRule, at: Date): boolean {
  if (rule.effectiveFrom && new Date(rule.effectiveFrom).getTime() > at.getTime()) return false;
  if (rule.effectiveTo && new Date(rule.effectiveTo).getTime() < at.getTime()) return false;
  return true;
}

/**
 * How specifically a rule's jurisdiction matches the requested one. Higher wins.
 * Exact region beats country beats wildcard, so a Cairo-specific rate is never
 * shadowed by a country default.
 */
function jurisdictionWeight(ruleJurisdiction: string, requested: string): number {
  const rule = ruleJurisdiction.trim().toUpperCase();
  const req = requested.trim().toUpperCase();
  if (!rule) return 0;
  if (rule === '*') return 1;
  if (rule === req) return 4;
  const ruleCountry = rule.split('-')[0];
  const reqCountry = req.split('-')[0];
  if (ruleCountry && ruleCountry === reqCountry) return rule.includes('-') ? 2 : 3;
  return 0;
}

/** Config sanity — a rate outside 0..100 or a nameless rule is a bug, not a default. */
export function validateTaxRules(rules: TaxRule[]): string[] {
  const problems: string[] = [];
  rules.forEach((rule, i) => {
    if (!rule.jurisdiction || !rule.jurisdiction.trim()) {
      problems.push('rule[' + i + ']: jurisdiction is required');
    }
    if (!rule.productTaxClass || !rule.productTaxClass.trim()) {
      problems.push('rule[' + i + ']: productTaxClass is required');
    }
    if (!Number.isFinite(rule.rate) || rule.rate < 0 || rule.rate > 100) {
      problems.push('rule[' + i + ']: rate must be between 0 and 100');
    }
    if (!rule.name || !rule.name.trim()) {
      problems.push('rule[' + i + ']: name is required');
    }
  });
  return problems;
}

/**
 * Rule-table provider. Resolution order per line: the most specific jurisdiction
 * match, then the latest `effectiveFrom` in force at the quote date, then a
 * `'*'` fallback rule. No match at all yields a zero rate *with a warning* — a
 * quote silently taxed at the tenant default is how the wrong rate ships.
 */
export function createRuleTableTaxProvider(
  rules: TaxRule[],
  opts: { fallback?: TaxRule } = {}
): SyncTaxProvider {
  const problems = validateTaxRules(rules);
  if (problems.length > 0) {
    throw new Error('Invalid tax rule table: ' + problems.join('; '));
  }
  const table = rules.slice();

  function resolve(
    line: TaxLineInput,
    request: TaxRequest,
    at: Date
  ): { rule?: TaxRule; warning?: string } {
    if (!line.taxable) return { rule: undefined };
    const taxClass = (line.productTaxClass ?? DEFAULT_CLASS).trim().toUpperCase();
    const candidates = table
      .filter((rule) => withinWindow(rule, at))
      .map((rule) => ({ rule, weight: jurisdictionWeight(rule.jurisdiction, request.jurisdiction) }))
      .filter((c) => c.weight > 0)
      .filter((c) => ruleClassMatches(c.rule.productTaxClass, taxClass))
      .sort((a, b) => {
        if (b.weight !== a.weight) return b.weight - a.weight;
        const aFrom = a.rule.effectiveFrom ? Date.parse(a.rule.effectiveFrom) : 0;
        const bFrom = b.rule.effectiveFrom ? Date.parse(b.rule.effectiveFrom) : 0;
        return bFrom - aFrom;
      });
    if (candidates.length > 0) return { rule: candidates[0]?.rule };
    if (opts.fallback) return { rule: opts.fallback };
    return {
      warning:
        'No tax rule for jurisdiction ' +
        request.jurisdiction +
        ' and tax class ' +
        taxClass +
        '; line taxed at 0%',
    };
  }

  return {
    name: 'rule-table',
    compute(request: TaxRequest): TaxComputation {
      return computeTaxes(request, resolve, { provider: 'rule-table' });
    },
  };
}

function ruleClassMatches(ruleClass: string, requested: string): boolean {
  const rule = ruleClass.trim().toUpperCase();
  if (rule === requested) return true;
  // `STANDARD` in the table also covers a product with no tax code at all, but
  // never covers an explicit special class such as REDUCED or ZERO.
  if (rule === DEFAULT_CLASS && (requested === DEFAULT_CLASS || requested === '')) return true;
  return false;
}

/**
 * Flat-rate provider — the previous behaviour, kept as an explicit provider so
 * tenants without a rule table still price exactly as they did before.
 */
export function createFlatRateTaxProvider(opts: {
  rate: number;
  name?: string;
  mode?: TaxMode;
}): SyncTaxProvider {
  return {
    name: 'flat-rate',
    compute(request: TaxRequest): TaxComputation {
      const resolve = (line: TaxLineInput) => {
        if (!line.taxable) return {};
        return {
          rule: {
            jurisdiction: request.jurisdiction || '*',
            productTaxClass: line.productTaxClass ?? DEFAULT_CLASS,
            rate: opts.rate,
            name: opts.name ?? 'TAX',
            mode: opts.mode,
          } satisfies TaxRule,
        };
      };
      return computeTaxes(request, resolve, { provider: 'flat-rate' });
    },
  };
}

type Resolver = (
  line: TaxLineInput,
  request: TaxRequest,
  at: Date
) => { rule?: TaxRule; warning?: string };

/**
 * The single place tax is calculated. Per line:
 *
 *   EXCLUSIVE: net = amount, tax = net * rate, gross = net + tax
 *   INCLUSIVE: gross = amount, net = gross / (1 + rate), tax = gross - net
 *
 * Every value is rounded to the currency scale, and the inclusive path derives
 * tax by subtraction so `net + tax === gross` holds exactly for every line.
 */
export function computeTaxes(
  request: TaxRequest,
  resolve: Resolver,
  meta: { provider: string }
): TaxComputation {
  const roundMoney = (input: MoneyInput) => round(input, request.currency);
  const mode: TaxMode = request.mode ?? 'EXCLUSIVE';
  const at = request.at ?? new Date();
  const warnings: string[] = [];
  const lines: TaxLineResult[] = [];

  for (const line of request.lines) {
    const amount = roundMoney(line.amount);
    const { rule, warning } = resolve(line, request, at);
    if (warning) warnings.push(warning);

    if (!line.taxable || !rule || rule.rate === 0) {
      lines.push({
        key: line.key,
        taxName: rule?.name ?? 'EXEMPT',
        taxPercent: 0,
        net: amount.toNumber(),
        tax: 0,
        gross: amount.toNumber(),
        rule,
      });
      continue;
    }

    const lineMode = rule.mode ?? mode;
    const rate = new Decimal(rule.rate);
    if (lineMode === 'INCLUSIVE') {
      const gross = amount;
      const net = roundMoney(gross.div(new Decimal(1).plus(rate.div(100))));
      const tax = gross.minus(net);
      lines.push({
        key: line.key,
        taxName: rule.name,
        taxPercent: rule.rate,
        net: net.toNumber(),
        tax: tax.toNumber(),
        gross: gross.toNumber(),
        rule,
      });
    } else {
      const net = amount;
      const tax = roundMoney(net.times(rate).div(100));
      lines.push({
        key: line.key,
        taxName: rule.name,
        taxPercent: rule.rate,
        net: net.toNumber(),
        tax: tax.toNumber(),
        gross: net.plus(tax).toNumber(),
        rule,
      });
    }
  }

  const subtotal = roundMoney(
    lines.reduce<Decimal>((sum, l) => sum.plus(toDecimal(l.net)), new Decimal(0))
  );
  const taxTotal = roundMoney(
    lines.reduce<Decimal>((sum, l) => sum.plus(toDecimal(l.tax)), new Decimal(0))
  );

  // Breakdown grouped by (name, rate) so a multi-jurisdiction invoice prints one
  // line per rate instead of one line per product.
  const groups = new Map<string, TaxBreakdownEntry>();
  for (const line of lines) {
    if (line.tax === 0) continue;
    const key = line.taxName + '@' + line.taxPercent;
    const existing = groups.get(key);
    if (existing) {
      existing.amount = roundMoney(new Decimal(existing.amount).plus(line.tax)).toNumber();
    } else {
      groups.set(key, {
        name: line.taxName,
        rate: line.taxPercent,
        amount: roundMoney(line.tax).toNumber(),
      });
    }
  }

  return {
    provider: meta.provider,
    mode,
    jurisdiction: request.jurisdiction,
    lines,
    subtotal: subtotal.toNumber(),
    taxTotal: taxTotal.toNumber(),
    total: roundMoney(subtotal.plus(taxTotal)).toNumber(),
    breakdown: Array.from(groups.values()),
    warnings,
  };
}
