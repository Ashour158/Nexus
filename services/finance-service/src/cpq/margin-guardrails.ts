import { Decimal } from 'decimal.js';

/**
 * Tenant / LegalEntity / PriceBook / Category / Product Margin Guardrails (v2.0 Engine 4).
 *
 * Replaces the hardcoded global `MIN_MARGIN_PCT` fallback with database-backed,
 * specificity-ordered rules evaluated in exact `Decimal.js` arithmetic.
 *
 * Specificity precedence (most specific wins; ties broken by `priority` DESC):
 *   1. Product (`productId`)
 *   2. Product Category (`productCategory`, case-insensitive)
 *   3. Price Book (`priceBookId`)
 *   4. Legal Entity (`legalEntityId`)
 *   5. Tenant Default (all 4 scope fields null)
 *   6. Environment fallback (`MIN_MARGIN_PCT` or 10%)
 */

export type DecimalLike = number | string | Decimal | { toString(): string };

export type MarginRuleRecord = {
  id: string;
  name: string;
  legalEntityId: string | null;
  priceBookId: string | null;
  productCategory: string | null;
  productId: string | null;
  minMarginPct: DecimalLike;
  warnMarginPct: DecimalLike | null;
  approverRole: string | null;
  priority: number;
  isActive: boolean;
};

export type MarginLineInput = {
  productId: string;
  productName: string;
  productCategory?: string | null;
  quantity: number;
  /** Post-discount pre-tax line revenue total. */
  lineRevenue: Decimal;
  /** Per-unit cost if known; null/undefined means no cost data for this line. */
  unitCost?: Decimal | null;
};

export type MarginRuleMatchSummary = {
  id: string;
  name: string;
  minMarginPct: number;
  warnMarginPct: number | null;
  approverRole: string | null;
};

export type LineMarginEvaluation = {
  productId: string;
  productName: string;
  revenue: number;
  cost: number | null;
  marginAmount: number | null;
  marginPercent: number | null;
  appliedRule: MarginRuleMatchSummary | null;
  floorBreached: boolean;
  warningTriggered: boolean;
};

export type MarginGuardrailEvaluation = {
  marginable: boolean;
  marginTotal?: number;
  marginPercent?: number;
  minMarginPct: number;
  warnMarginPct: number | null;
  floorBreached: boolean;
  warningTriggered: boolean;
  approverRole?: string;
  appliedRule?: MarginRuleMatchSummary;
  breachReasons: string[];
  warnings: string[];
  lineBreakdown: LineMarginEvaluation[];
};

export function getFallbackMinMarginPct(): number {
  const raw = Number(process.env.MIN_MARGIN_PCT);
  return Number.isFinite(raw) ? raw : 10;
}

function toNum(v: DecimalLike): number {
  if (typeof v === 'number') return v;
  if (v instanceof Decimal) return v.toNumber();
  return Number(v.toString());
}

function toSummary(rule: MarginRuleRecord): MarginRuleMatchSummary {
  return {
    id: rule.id,
    name: rule.name,
    minMarginPct: toNum(rule.minMarginPct),
    warnMarginPct: rule.warnMarginPct !== null && rule.warnMarginPct !== undefined ? toNum(rule.warnMarginPct) : null,
    approverRole: rule.approverRole ?? null,
  };
}

function computeSpecificity(
  rule: MarginRuleRecord,
  ctx: {
    legalEntityId?: string | null;
    priceBookId?: string | null;
    productCategory?: string | null;
    productId?: string | null;
  }
): number | null {
  if (!rule.isActive) return null;

  let score = 1; // Tenant default baseline

  if (rule.productId) {
    if (!ctx.productId || rule.productId !== ctx.productId) return null;
    score += 1000;
  }

  if (rule.productCategory) {
    if (
      !ctx.productCategory ||
      rule.productCategory.trim().toLowerCase() !== ctx.productCategory.trim().toLowerCase()
    ) {
      return null;
    }
    score += 100;
  }

  if (rule.priceBookId) {
    if (!ctx.priceBookId || rule.priceBookId !== ctx.priceBookId) return null;
    score += 50;
  }

  if (rule.legalEntityId) {
    if (!ctx.legalEntityId || rule.legalEntityId !== ctx.legalEntityId) return null;
    score += 25;
  }

  return score;
}

/**
 * Selects the single highest-specificity active rule matching `ctx`.
 * Ties are broken by `priority` DESC.
 */
export function resolveBestMarginRule(
  rules: MarginRuleRecord[],
  ctx: {
    legalEntityId?: string | null;
    priceBookId?: string | null;
    productCategory?: string | null;
    productId?: string | null;
  }
): MarginRuleRecord | null {
  let bestRule: MarginRuleRecord | null = null;
  let bestScore = -1;

  for (const rule of rules) {
    const score = computeSpecificity(rule, ctx);
    if (score === null) continue;
    if (
      !bestRule ||
      score > bestScore ||
      (score === bestScore && rule.priority > bestRule.priority)
    ) {
      bestRule = rule;
      bestScore = score;
    }
  }

  return bestRule;
}

/**
 * Evaluates quote-level and per-line margin guardrails using exact `Decimal.js` math.
 */
export function evaluateMarginGuardrails(params: {
  rules: MarginRuleRecord[];
  subtotal: Decimal;
  lines: MarginLineInput[];
  legalEntityId?: string | null;
  priceBookId?: string | null;
  fallbackMinMarginPct?: number;
}): MarginGuardrailEvaluation {
  const fallbackMin = params.fallbackMinMarginPct ?? getFallbackMinMarginPct();
  const quoteRule = resolveBestMarginRule(params.rules, {
    legalEntityId: params.legalEntityId,
    priceBookId: params.priceBookId,
  });

  const quoteMinPct = quoteRule ? toNum(quoteRule.minMarginPct) : fallbackMin;
  const quoteWarnPct =
    quoteRule && quoteRule.warnMarginPct !== null && quoteRule.warnMarginPct !== undefined
      ? toNum(quoteRule.warnMarginPct)
      : null;

  let marginable = false;
  let totalCost = new Decimal(0);
  const lineBreakdown: LineMarginEvaluation[] = [];
  const breachReasons: string[] = [];
  const warnings: string[] = [];
  let approverRole: string | undefined;

  for (const line of params.lines) {
    const lineRule = resolveBestMarginRule(params.rules, {
      legalEntityId: params.legalEntityId,
      priceBookId: params.priceBookId,
      productCategory: line.productCategory,
      productId: line.productId,
    });

    if (!line.unitCost) {
      lineBreakdown.push({
        productId: line.productId,
        productName: line.productName,
        revenue: line.lineRevenue.toNumber(),
        cost: null,
        marginAmount: null,
        marginPercent: null,
        appliedRule: lineRule ? toSummary(lineRule) : null,
        floorBreached: false,
        warningTriggered: false,
      });
      continue;
    }

    marginable = true;
    const lineCost = line.unitCost.times(line.quantity);
    totalCost = totalCost.plus(lineCost);
    const lineMargin = line.lineRevenue.minus(lineCost);
    const lineMarginPct = line.lineRevenue.gt(0)
      ? lineMargin.div(line.lineRevenue).times(100)
      : new Decimal(0);

    // Only enforce per-line breaches when a product- or category-scoped rule explicitly targets this line.
    const isLineSpecificRule = Boolean(lineRule && (lineRule.productId || lineRule.productCategory));
    let lineBreached = false;
    let lineWarned = false;

    if (isLineSpecificRule && lineRule) {
      const ruleMin = toNum(lineRule.minMarginPct);
      const ruleWarn =
        lineRule.warnMarginPct !== null && lineRule.warnMarginPct !== undefined
          ? toNum(lineRule.warnMarginPct)
          : null;

      if (lineMarginPct.lt(ruleMin)) {
        lineBreached = true;
        breachReasons.push(
          `Line margin for ${line.productName} (${lineMarginPct.toFixed(2)}%) is below rule "${lineRule.name}" floor (${ruleMin}%)`
        );
        if (lineRule.approverRole && !approverRole) {
          approverRole = lineRule.approverRole;
        }
      } else if (ruleWarn !== null && lineMarginPct.lt(ruleWarn)) {
        lineWarned = true;
        warnings.push(
          `Line margin for ${line.productName} (${lineMarginPct.toFixed(2)}%) is below warning threshold (${ruleWarn}%) on rule "${lineRule.name}"`
        );
      }
    }

    lineBreakdown.push({
      productId: line.productId,
      productName: line.productName,
      revenue: line.lineRevenue.toNumber(),
      cost: lineCost.toNumber(),
      marginAmount: lineMargin.toNumber(),
      marginPercent: lineMarginPct.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toNumber(),
      appliedRule: lineRule ? toSummary(lineRule) : null,
      floorBreached: lineBreached,
      warningTriggered: lineWarned,
    });
  }

  if (!marginable) {
    return {
      marginable: false,
      minMarginPct: quoteMinPct,
      warnMarginPct: quoteWarnPct,
      floorBreached: false,
      warningTriggered: false,
      appliedRule: quoteRule ? toSummary(quoteRule) : undefined,
      breachReasons: [],
      warnings: [],
      lineBreakdown,
    };
  }

  const marginDec = params.subtotal.minus(totalCost);
  const marginPctDec = params.subtotal.gt(0)
    ? marginDec.div(params.subtotal).times(100)
    : new Decimal(0);

  let quoteBreached = false;
  let quoteWarned = false;

  if (marginPctDec.lt(quoteMinPct)) {
    quoteBreached = true;
    const ruleLabel = quoteRule ? ` (rule "${quoteRule.name}")` : '';
    breachReasons.unshift(
      `Total margin ${marginPctDec.toFixed(2)}% is below the ${quoteMinPct}% floor${ruleLabel}`
    );
    if (quoteRule?.approverRole && !approverRole) {
      approverRole = quoteRule.approverRole;
    }
  } else if (quoteWarnPct !== null && marginPctDec.lt(quoteWarnPct)) {
    quoteWarned = true;
    warnings.unshift(
      `Total margin ${marginPctDec.toFixed(2)}% is below warning threshold (${quoteWarnPct}%)`
    );
  }

  return {
    marginable: true,
    marginTotal: marginDec.toNumber(),
    marginPercent: marginPctDec.toNumber(),
    minMarginPct: quoteMinPct,
    warnMarginPct: quoteWarnPct,
    floorBreached: quoteBreached || lineBreakdown.some((l) => l.floorBreached),
    warningTriggered: quoteWarned || lineBreakdown.some((l) => l.warningTriggered),
    approverRole,
    appliedRule: quoteRule ? toSummary(quoteRule) : undefined,
    breachReasons,
    warnings,
    lineBreakdown,
  };
}

/**
 * Safely loads active `MarginRule` rows for a tenant.
 * Guards against mocked unit-test Prisma clients that omit the `marginRule` delegate.
 */
export async function loadTenantMarginRules(
  prisma: unknown,
  tenantId: string
): Promise<MarginRuleRecord[]> {
  const client = prisma as {
    marginRule?: {
      findMany: (args: {
        where: { tenantId: string; isActive: boolean };
        orderBy: Array<{ priority: 'desc' } | { createdAt: 'desc' }>;
      }) => Promise<MarginRuleRecord[]>;
    };
  };
  if (!client?.marginRule?.findMany) {
    return [];
  }
  return client.marginRule.findMany({
    where: { tenantId, isActive: true },
    orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
  });
}
