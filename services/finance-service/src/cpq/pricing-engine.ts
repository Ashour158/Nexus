import { taxCountry } from '../lib/tax-country.js';
import { precision } from '../lib/settlement-engine.js';
import { Decimal } from 'decimal.js';
import type {
  CpqLineItem,
  CpqPricingRequest,
  CpqPricingResult,
} from '@nexus/shared-types';
import { BusinessRuleError, callInternalService, NotFoundError } from '@nexus/service-utils';
import { roundMoney as round } from '../lib/money.js';
import {
  createFlatRateTaxProvider,
  type TaxMode,
  type TaxProvider,
} from './tax-engine.js';
import {
  evaluateMarginGuardrails,
  getFallbackMinMarginPct,
  loadTenantMarginRules,
  type LineMarginEvaluation,
  type MarginLineInput,
  type MarginRuleMatchSummary,
} from './margin-guardrails.js';
import {
  Prisma,
  type PrismaClient,
  type Product as PrismaProduct,
  type PriceTier as PrismaPriceTier,
} from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';

/** Accepts either the raw Prisma client or the tenant-isolated extended client. */
export type EnginePrisma = PrismaClient | FinancePrisma;

/**
 * Locally-extended pricing request. The shared `CpqPricingRequest` type lives
 * in `@nexus/shared-types` (which this service does not own); the flagship CPQ
 * features are threaded through as *optional* extras so callers that omit them
 * behave exactly as before.
 */
export type CpqPricingRequestEx = CpqPricingRequest & {
  /** Price Books — when present, `PriceBookEntry` prices override list price (Rule 1). */
  priceBookId?: string | null;
  /** Optional operating LegalEntity ID used for entity-scoped `MarginRule` resolution. */
  legalEntityId?: string | null;
  /**
   * Tax jurisdiction for this quote (ISO country or region, e.g. `EG`,
   * `EG-CAIRO`, `DE`). When omitted the account's billing country is used, and
   * failing that the tenant default rate — the pre-existing behaviour.
   */
  jurisdiction?: string | null;
  /** Whether quoted prices include tax. Defaults to `EXCLUSIVE`. */
  taxMode?: TaxMode;
};

/**
 * Engine wiring seams. Both are optional: an engine constructed without options
 * prices exactly as it did before the tax engine existed (one flat tenant rate).
 */
export interface CpqPricingOptions {
  /** Jurisdiction-aware tax provider; overrides the tenant flat rate. */
  taxProvider?: TaxProvider;
  /** Jurisdiction to assume when neither the request nor the account names one. */
  jurisdiction?: string;
}

/**
 * Locally-extended pricing result. Adds margin + multi-currency fields that are
 * only populated when the corresponding inputs/config exist. Consumers read
 * these off the base result defensively.
 */
export type CpqPricingResultEx = CpqPricingResult & {
  /** Total margin (revenue − cost) in quote currency; undefined when no cost data. */
  marginTotal?: number;
  /** Total margin as a percentage of revenue; undefined when no cost data. */
  marginPercent?: number;
  /** Effective margin floor rule applied from `MarginRule`, if configured. */
  marginRuleApplied?: MarginRuleMatchSummary;
  /** Advisory warnings when margin falls below `warnMarginPct` without breaching the floor. */
  marginWarnings?: string[];
  /** Highest-priority approver role required when a `MarginRule` floor is breached. */
  marginApproverRole?: string;
  /** Per-line margin breakdown for live rep simulator and approval reviewers. */
  lineMargins?: LineMarginEvaluation[];
  /** Tenant base currency, when it differs from the quote currency. */
  baseCurrency?: string;
  /**
   * FX rate quoteCurrency → baseCurrency. Absent when there is no active rate
   * for the pair; it is never fabricated as 1, because a base total computed at
   * 1:1 is a wrong number that looks authoritative.
   */
  exchangeRate?: number;
  /** Quote `total` converted into the base currency. Absent when no rate exists. */
  baseTotal?: number;
  /**
   * Set when the tenant has a base currency, the quote is in another currency,
   * and there is no active rate for the pair. The base figures are absent rather
   * than guessed, and the quote carries this so approval and any base-currency
   * total can name the missing pair instead of silently dropping the quote.
   */
  missingBaseRate?: { from: string; to: string };
  /** Echo of the price book actually used, when resolved. */
  priceBookId?: string;
  /** Tax jurisdiction the lines were taxed under. */
  taxJurisdiction?: string;
  /** `EXCLUSIVE` (tax added on top) or `INCLUSIVE` (tax backed out of the price). */
  taxMode?: TaxMode;
  /** Non-fatal tax problems (e.g. no rule for the jurisdiction). */
  taxWarnings?: string[];
};

/**
 * CPQ Pricing Engine — Section 40.
 *
 * Applies the 10-rule pricing waterfall in strict priority order:
 *
 *   1. List Price          — baseline from product catalog.
 *   2. Customer Tier       — STRATEGIC 25% · ENTERPRISE 15% · MID_MARKET 10% · SMB 5%.
 *   3. Volume Discount     — quantity-based price tiers.
 *   4. Bundle Discount     — additive discount when a required bundle is fully in the cart.
 *   5. Promotional Code    — DB-backed promo codes (validity window, redemption cap,
 *                            product allow-list).
 *   6. Competitive         — per-line competitive override (meet/beat).
 *   7. Floor Price         — hard minimum; working price is clamped upward and a warning
 *                            is surfaced so reps see what happened.
 *   8. Non-Standard        — manual override below the floored working price; when
 *                            applied, flips `approvalRequired = true`.
 *   9. Payment Terms       — additional 2% discount for `NET_0` / `PREPAID`.
 *  10. Free Items          — BOGO / add-on free items appended to the quote.
 *
 * All monetary arithmetic uses `decimal.js` — no native JS floating point.
 */

// ─── Internal types ─────────────────────────────────────────────────────────

/**
 * Structured shape of the JSON-stored per-product rules. Prisma stores the
 * column as `Json`; we narrow it at read time.
 */
interface PricingRule {
  type: 'TIER' | 'BUNDLE' | 'FLOOR' | 'BOGO' | 'PROMO' | string;
  discountPercent?: number;
  discountFlat?: number;
  /** Used by `BUNDLE` — all of these product IDs must be in the cart. */
  requiredProducts?: string[];
  /** Used by `FLOOR` — per-tier floor with a `DEFAULT` fallback key. */
  floors?: Record<string, number>;
  conditions?: Array<{ field: string; operator: string; value: unknown }>;
}

interface PriceTier {
  minQty: number;
  maxQty: number | null;
  unitPrice: Decimal;
}

/** Engine-internal shape of a `PriceBookEntry` row used for Rule-1 override. */
interface PriceBookEntryRow {
  minQty: number;
  unitPrice: Decimal;
  discountPct: number;
}

/** Engine-internal product shape after Prisma → domain conversion. */
interface ProductWithTiers {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  listPrice: Decimal;
  billingType: string;
  taxable: boolean;
  /** Product tax class (Prisma `Product.taxCode`); `null` → `STANDARD`. */
  taxCode: string | null;
  pricingRules: PricingRule[];
  priceTiers: PriceTier[];
}

interface AccountPricingContext {
  /** STRATEGIC · ENTERPRISE · MID_MARKET · SMB (matches `Account.tier`). */
  tier: string;
  totalRevenue: Decimal;
  /** Per-productId negotiated discount %. Reserved for future pre-approved overrides. */
  negotiatedRates: Record<string, number>;
}

const TIER_DISCOUNTS: Record<string, number> = {
  STRATEGIC: 25,
  ENTERPRISE: 15,
  MID_MARKET: 10,
  SMB: 5,
};

/** Rule 9 — flat early-payment discount. */
const EARLY_PAYMENT_DISCOUNT_PERCENT = 2;


// ─── Type guards ────────────────────────────────────────────────────────────

/** Defensive narrow of `Product.pricingRules` from `Prisma.JsonValue` → `PricingRule[]`. */
function parsePricingRules(json: Prisma.JsonValue | null): PricingRule[] {
  if (!Array.isArray(json)) return [];
  const out: PricingRule[] = [];
  for (const entry of json) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      const type = record.type;
      if (typeof type !== 'string') continue;
      const rule: PricingRule = { type };
      if (typeof record.discountPercent === 'number')
        rule.discountPercent = record.discountPercent;
      if (typeof record.discountFlat === 'number')
        rule.discountFlat = record.discountFlat;
      if (Array.isArray(record.requiredProducts)) {
        rule.requiredProducts = record.requiredProducts.filter(
          (x): x is string => typeof x === 'string'
        );
      }
      if (
        record.floors &&
        typeof record.floors === 'object' &&
        !Array.isArray(record.floors)
      ) {
        const floors: Record<string, number> = {};
        for (const [k, v] of Object.entries(
          record.floors as Record<string, unknown>
        )) {
          if (typeof v === 'number') floors[k] = v;
        }
        rule.floors = floors;
      }
      if (Array.isArray(record.conditions)) {
        rule.conditions = record.conditions
          .filter(
            (c): c is Record<string, unknown> =>
              c !== null && typeof c === 'object' && !Array.isArray(c)
          )
          .map((c) => ({
            field: String(c.field ?? ''),
            operator: String(c.operator ?? ''),
            value: c.value,
          }));
      }
      out.push(rule);
    }
  }
  return out;
}

/** Converts a Prisma `Product` (with `priceTiers`) into the engine's domain shape. */
function toProductWithTiers(
  row: PrismaProduct & { priceTiers: PrismaPriceTier[] }
): ProductWithTiers {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    category: row.category ?? null,
    listPrice: new Decimal(row.listPrice.toString()),
    billingType: row.billingType,
    taxable: row.taxable,
    taxCode: row.taxCode ?? null,
    pricingRules: parsePricingRules(row.pricingRules),
    priceTiers: row.priceTiers.map((t) => ({
      minQty: t.minQty,
      maxQty: t.maxQty,
      unitPrice: new Decimal(t.unitPrice.toString()),
    })),
  };
}

function toDecimal(value: number | string | Prisma.Decimal | null | undefined): Decimal {
  if (value === null || value === undefined) return new Decimal(0);
  if (value instanceof Decimal) return value;
  return new Decimal(value.toString());
}

// ─── Engine ─────────────────────────────────────────────────────────────────

export class CpqPricingEngine {
  constructor(
    private readonly prisma: EnginePrisma,
    private readonly options: CpqPricingOptions = {}
  ) {}

  /**
   * Runs the full 10-rule waterfall for the given request and returns the priced
   * quote with totals and audit trail.
   *
   * @throws {NotFoundError} When any requested product does not exist / is inactive
   *                         for the given tenant.
   */
  async calculate(req: CpqPricingRequestEx): Promise<CpqPricingResultEx> {
    const roundMoney = (input: Decimal | number) => round(input, req.currency);
    // ── Load products + tiers in one query ─────────────────────────────────
    const productIds = req.items.map((i) => i.productId);
    const rawProducts = await this.prisma.product.findMany({
      where: { id: { in: productIds }, tenantId: req.tenantId, isActive: true },
      include: { priceTiers: true },
    });
    for (const row of rawProducts) {
      if (row.currency && row.currency !== req.currency) {
        throw new BusinessRuleError(`${row.name} is priced in ${row.currency}. Select a product in ${req.currency} or change the quote currency.`);
      }
    }
    const productMap = new Map<string, ProductWithTiers>(
      rawProducts.map((p) => [p.id, toProductWithTiers(p)])
    );

    // ── Price Books (feature 1) ────────────────────────────────────────────
    // When a price book is supplied, load its entries so Rule-1 list price can
    // be overridden per (product, qty tier). Absent/unresolved → falls back to
    // Product.listPrice, i.e. exactly the previous behaviour.
    const priceBookId = req.priceBookId ?? null;
    let resolvedPriceBookId: string | undefined;
    const priceBookEntries = new Map<string, PriceBookEntryRow[]>();
    if (priceBookId) {
      const book = await this.prisma.priceBook.findFirst({
        where: { id: priceBookId, tenantId: req.tenantId, isActive: true, deletedAt: null },
        select: { id: true },
      });
      if (book) {
        resolvedPriceBookId = book.id;
        const entries = await this.prisma.priceBookEntry.findMany({
          where: {
            tenantId: req.tenantId,
            priceBookId: book.id,
            productId: { in: productIds },
          },
        });
        for (const entry of entries) {
          const list = priceBookEntries.get(entry.productId) ?? [];
          list.push({
            minQty: entry.minQty,
            unitPrice: new Decimal(entry.unitPrice.toString()),
            discountPct: entry.discountPct,
          });
          priceBookEntries.set(entry.productId, list);
        }
      }
    }

    // ── Cost data for margin (feature 2) ───────────────────────────────────
    // Preferred cost is the preferred/active VendorProduct.costPrice; otherwise
    // Product.cost. Missing cost → line contributes no margin (undefined).
    const costMap = await this.loadCostMap(req.tenantId, productIds, productMap);
    const marginLines: MarginLineInput[] = [];

    // ── Load account pricing context ───────────────────────────────────────
    const account = await this.prisma.account.findFirst({
      where: { id: req.accountId, tenantId: req.tenantId },
    });
    const accountCtx: AccountPricingContext = {
      tier: account?.tier ?? '',
      totalRevenue: toDecimal(account?.annualRevenue),
      negotiatedRates: {},
    };

    const lineItems: CpqLineItem[] = [];
    const appliedRules: string[] = [];
    const floorWarnings: string[] = [];
    let approvalRequired = false;
    const approvalReasons: string[] = [];

    for (const reqItem of req.items) {
      const product = productMap.get(reqItem.productId);
      if (!product) {
        throw new NotFoundError('Product', reqItem.productId);
      }

      const qty = reqItem.quantity;
      // ── Rule 1: List Price baseline ───────────────────────────────────────
      // Price book entry (when present) overrides the catalog list price.
      const listPrice = this.resolveListPrice(
        product,
        priceBookEntries.get(product.id),
        qty
      );
      let discountPercent = new Decimal(0);

      // ── Rule 2: Customer Tier Discount ────────────────────────────────────
      const tierDiscount = new Decimal(TIER_DISCOUNTS[accountCtx.tier] ?? 0);
      if (tierDiscount.gt(0)) {
        discountPercent = discountPercent.plus(tierDiscount);
        appliedRules.push(
          `Tier discount (${accountCtx.tier}): -${tierDiscount.toFixed(2)}%`
        );
      }

      // ── Rule 3: Volume / Price Tier ───────────────────────────────────────
      const tierPrice = this.getVolumeTierPrice(product.priceTiers, qty);
      if (tierPrice && tierPrice.lt(listPrice)) {
        const volDiscount = listPrice
          .minus(tierPrice)
          .div(listPrice)
          .times(100);
        // COM-03: the volume tier is an absolute price floor/replacement, not an
        // additive discount. Stacking it on top of the customer-tier discount
        // double-discounts the customer. Take whichever yields the better (lower)
        // price — i.e. the deeper discount — instead of summing both percentages.
        if (volDiscount.gt(discountPercent)) {
          discountPercent = volDiscount;
          appliedRules.push(
            `Volume tier (qty ${qty}): -${volDiscount.toFixed(2)}%`
          );
        }
      }

      // ── Rule 4: Bundle Discount ───────────────────────────────────────────
      const bundleDiscount = this.checkBundleDiscount(
        product.id,
        productIds,
        product.pricingRules
      );
      if (bundleDiscount > 0) {
        discountPercent = discountPercent.plus(bundleDiscount);
        appliedRules.push(`Bundle discount: -${bundleDiscount}%`);
      }

      // ── Rule 5: Promotional Code ──────────────────────────────────────────
      if (req.appliedPromos && req.appliedPromos.length > 0) {
        const promoDiscount = await this.getPromoDiscount(
          req.tenantId,
          req.appliedPromos,
          product.id
        );
        if (promoDiscount > 0) {
          discountPercent = discountPercent.plus(promoDiscount);
          appliedRules.push(`Promo code: -${promoDiscount}%`);
          // RR-H9: promo redemption (uses++) is committed ONLY at order commit
          // (quote → order conversion), never on preview/calculate. See
          // `commitPromoRedemptions` in commercial-records.use-case.ts.
        }
      }

      // ── Rule 6: Competitive Pricing ───────────────────────────────────────
      if (reqItem.competitiveOverridePrice !== undefined) {
        const compPrice = toDecimal(reqItem.competitiveOverridePrice);
        if (compPrice.lt(listPrice)) {
          const compDiscount = listPrice
            .minus(compPrice)
            .div(listPrice)
            .times(100);
          // Competitive is meet-or-beat → *replace* accumulated discount if it's
          // deeper than anything we've already stacked.
          if (compDiscount.gt(discountPercent)) {
            discountPercent = compDiscount;
            appliedRules.push(
              `Competitive pricing: -${compDiscount.toFixed(2)}%`
            );
          }
        }
      }

      // COM-01: cap the cumulative discount at 100% so stacked discounts can
      // never invert the price. All arithmetic stays in Decimal (decimal.js).
      if (discountPercent.gt(100)) discountPercent = new Decimal(100);
      if (discountPercent.lt(0)) discountPercent = new Decimal(0);

      // Apply accumulated discount to obtain the post-rules-1..6 working price.
      let workingPrice = listPrice.times(
        new Decimal(1).minus(discountPercent.div(100))
      );
      // COM-01: floor the resulting unit price at >= 0 as a final safety net.
      if (workingPrice.lt(0)) workingPrice = new Decimal(0);

      // ── Rule 7: Floor Price Enforcement ───────────────────────────────────
      const floorPrice = this.getFloorPrice(product, accountCtx.tier);
      if (floorPrice && workingPrice.lt(floorPrice)) {
        floorWarnings.push(
          `${product.name}: price floored at ${req.currency} ${floorPrice.toFixed(precision(req.currency))}`
        );
        workingPrice = floorPrice;
        discountPercent = listPrice
          .minus(workingPrice)
          .div(listPrice)
          .times(100);
      }

      // ── Rule 8: Non-Standard Approval ─────────────────────────────────────
      // A manual override is a *deliberate* sub-floor concession that flips
      // approvalRequired — it is the one path allowed below the floor, so the
      // Rule-9 re-clamp below must NOT undo it.
      let manualOverrideApplied = false;
      if (reqItem.manualOverridePrice !== undefined) {
        const overridePrice = toDecimal(reqItem.manualOverridePrice);
        if (overridePrice.lt(workingPrice)) {
          workingPrice = overridePrice;
          discountPercent = listPrice
            .minus(workingPrice)
            .div(listPrice)
            .times(100);
          approvalRequired = true;
          manualOverrideApplied = true;
          approvalReasons.push(
            `Non-standard price override on ${product.name}`
          );
          appliedRules.push(
            `Manual override on ${product.name}: ${req.currency} ${overridePrice.toFixed(precision(req.currency))}`
          );
        }
      }

      // ── Rule 9: Payment Terms Discount ────────────────────────────────────
      if (req.paymentTerms === 'NET_0' || req.paymentTerms === 'PREPAID') {
        const payDiscount = new Decimal(EARLY_PAYMENT_DISCOUNT_PERCENT);
        workingPrice = workingPrice.times(
          new Decimal(1).minus(payDiscount.div(100))
        );
        discountPercent = listPrice
          .minus(workingPrice)
          .div(listPrice)
          .times(100);
        appliedRules.push(
          `Early payment (${req.paymentTerms}): -${payDiscount.toFixed(2)}%`
        );
      }

      // ── Floor re-enforcement (post Rule 9) ────────────────────────────────
      // The Rule-9 early-payment multiplier is applied AFTER the Rule-7 floor
      // clamp, so a working price sitting exactly at the floor would be pushed
      // ~2% below it with no guard. Re-clamp to the floor here (unless a manual
      // override already carried this line below the floor under approval).
      if (floorPrice && !manualOverrideApplied && workingPrice.lt(floorPrice)) {
        floorWarnings.push(
          `${product.name}: price re-floored at ${req.currency} ${floorPrice.toFixed(precision(req.currency))} after payment-term discount`
        );
        workingPrice = floorPrice;
        discountPercent = listPrice
          .minus(workingPrice)
          .div(listPrice)
          .times(100);
      }

      if (precision(req.currency) !== 2) workingPrice = roundMoney(workingPrice);
      const discountAmount = listPrice.minus(workingPrice);
      const total = workingPrice.times(qty);

      // ── Margin (feature 2 & v2.0 Engine 4) ────────────────────────────────
      const unitCost = costMap.get(product.id);
      marginLines.push({
        productId: product.id,
        productName: product.name,
        productCategory: product.category,
        quantity: qty,
        lineRevenue: total,
        unitCost: unitCost ?? null,
      });

      lineItems.push({
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        quantity: qty,
        listPrice: listPrice.toNumber(),
        unitPrice: workingPrice.toNumber(),
        discountPercent: discountPercent.toNumber(),
        discountAmount: discountAmount.toNumber(),
        total: total.toNumber(),
        taxPercent: 0,
        taxAmount: 0,
        billingType: product.billingType,
      });
    }

    // ── Rule 10: Free Items ──────────────────────────────────────────────────
    const freeItems = this.computeFreeItems(req.items, lineItems, productMap);
    if (freeItems.length > 0) {
      lineItems.push(...freeItems);
      appliedRules.push(
        `Free items added: ${freeItems.map((f) => f.productName).join(', ')}`
      );
    }

    // ── Totals ───────────────────────────────────────────────────────────────
    // Discount ordering is already settled above (per-line, rules 2→9); tax is
    // applied to the POST-discount line total, never to list price. Rounding
    // happens once, here, at the currency scale.
    const subtotal = roundMoney(
      lineItems.reduce((sum, i) => sum.plus(new Decimal(i.total)), new Decimal(0))
    );
    const discountTotal = roundMoney(
      lineItems.reduce(
        (sum, i) => sum.plus(new Decimal(i.discountAmount).times(i.quantity)),
        new Decimal(0)
      )
    );

    // ── Tax engine ───────────────────────────────────────────────────────────
    // The provider resolves a rate per line (jurisdiction × product tax class)
    // and owns net/tax/gross reconciliation. With no provider configured we fall
    // back to the tenant flat rate, i.e. the exact previous arithmetic — except
    // that each line's tax is now rounded to the currency scale instead of being
    // stored as a fraction of a cent.
    // Finance holds negotiated pricing overrides. The CRM is authoritative for
    // the bill-to country, including accounts not mirrored in finance.
    let country = account?.country;
    if (!this.options.taxProvider && !account?.taxZoneId &&
        this.prisma.taxZone?.count && await this.prisma.taxZone.count({ where: { tenantId: req.tenantId, isActive: true, country: { not: null } } })) {
      const result = await callInternalService<{ data?: { id: string; country?: string | null; billingCountry?: string | null } }>({
        service: 'crm-service', tenantId: req.tenantId,
        baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
        path: '/api/v1/internal/accounts/' + encodeURIComponent(req.accountId), timeoutMs: 3000,
      });
      if (result.data?.id !== req.accountId) throw new BusinessRuleError('Verify the billing account before calculating tax.');
      country = result.data.billingCountry?.trim() || result.data.country || country;
    }
    country = taxCountry(country);
    const taxRate = await this.resolveTaxRate(req.tenantId, { taxZoneId: account?.taxZoneId, country });
    const taxMode: TaxMode = req.taxMode ?? 'EXCLUSIVE';
    const jurisdiction =
      req.jurisdiction ?? country ?? this.options.jurisdiction ?? '*';
    const taxProvider =
      this.options.taxProvider ??
      createFlatRateTaxProvider({ rate: (taxRate ?? 0) * 100, name: 'TAX', mode: taxMode });

    const computation = await taxProvider.compute({
      tenantId: req.tenantId,
      jurisdiction,
      mode: taxMode,
      currency: req.currency,
      lines: lineItems.map((item) => {
        const product = productMap.get(item.productId);
        return {
          key: item.productId,
          productTaxClass: product?.taxCode ?? undefined,
          taxable: product?.taxable ?? false,
          amount: item.total,
        };
      }),
    });

    lineItems.forEach((item, index) => {
      const taxed = computation.lines[index];
      item.taxPercent = taxed?.taxPercent ?? 0;
      item.taxAmount = taxed?.tax ?? 0;
    });

    const taxTotal = roundMoney(computation.taxTotal);
    // In INCLUSIVE mode the line totals already contain the tax, so the net
    // subtotal is the provider's (gross − tax) and adding the tax back lands on
    // the gross. In EXCLUSIVE mode the line totals are net and tax is added.
    const netSubtotal = taxMode === 'INCLUSIVE' ? roundMoney(computation.subtotal) : subtotal;
    const total = roundMoney(netSubtotal.plus(taxTotal));
    const taxWarnings = computation.warnings.slice();
    if (!this.options.taxProvider && taxRate === null) taxWarnings.push('No applicable tax rate configured. No tax added. Review Tax settings before sending.');

    // ── Margin totals + tenant/entity/category MarginRule guardrails ─────────
    // Revenue basis for margin is the pre-tax subtotal (sum of line totals).
    const tenantMarginRules = await loadTenantMarginRules(this.prisma, req.tenantId);
    const marginEval = evaluateMarginGuardrails({
      rules: tenantMarginRules,
      subtotal,
      lines: marginLines,
      legalEntityId: req.legalEntityId ?? null,
      priceBookId: resolvedPriceBookId ?? req.priceBookId ?? null,
      fallbackMinMarginPct: getFallbackMinMarginPct(),
    });

    const marginTotal = marginEval.marginTotal;
    const marginPercent = marginEval.marginPercent;
    const marginRuleApplied = marginEval.appliedRule;
    const marginWarnings = marginEval.warnings.length > 0 ? marginEval.warnings : undefined;
    const marginApproverRole = marginEval.approverRole;
    const lineMargins = marginEval.marginable ? marginEval.lineBreakdown : undefined;

    if (marginEval.floorBreached) {
      approvalRequired = true;
      approvalReasons.push(...marginEval.breachReasons);
    }

    // ── Multi-currency (feature 3) ───────────────────────────────────────────
    // When the quote currency differs from the tenant base currency, convert the
    // total using the active ExchangeRate. A missing rate leaves the base figures
    // absent and blocks approval; it is never filled in at 1:1.
    let baseCurrency: string | undefined;
    let exchangeRate: number | undefined;
    let baseTotal: number | undefined;
    let missingBaseRate: { from: string; to: string } | undefined;
    const fx = await this.resolveBaseCurrencyConversion(
      req.tenantId,
      req.currency,
      total
    );
    if (fx.status === 'converted') {
      baseCurrency = fx.baseCurrency;
      exchangeRate = fx.rate.toNumber();
      baseTotal = fx.baseTotal.toNumber();
    } else if (fx.status === 'missing-rate') {
      // The base figures stay absent. The quote still carries its own currency,
      // which is what the customer is quoted, but it cannot be approved until a
      // rate for the pair exists - that is a real approval block, and the reason
      // names the pair rather than saying "approval required".
      baseCurrency = fx.baseCurrency;
      missingBaseRate = { from: fx.from, to: fx.to };
      approvalRequired = true;
      approvalReasons.push(
        `No exchange rate ${fx.from}->${fx.to}: the base-currency total cannot be computed, so this quote cannot be approved until a rate for that pair exists`
      );
    }

    return {
      items: lineItems,
      subtotal: netSubtotal.toNumber(),
      discountTotal: discountTotal.toNumber(),
      taxTotal: taxTotal.toNumber(),
      total: total.toNumber(),
      appliedRules: [...new Set(appliedRules)],
      floorPriceWarnings: floorWarnings,
      approvalRequired,
      approvalReasons,
      marginTotal,
      marginPercent,
      marginRuleApplied,
      marginWarnings,
      marginApproverRole,
      lineMargins,
      baseCurrency,
      exchangeRate,
      baseTotal,
      missingBaseRate,
      priceBookId: resolvedPriceBookId,
      taxJurisdiction: jurisdiction,
      taxMode,
      taxWarnings,
    };
  }

  // Only a country-neutral default may apply outside a configured zone.
  private async resolveTaxRate(
    tenantId: string,
    account: { taxZoneId?: string | null; country?: string | null } | null
  ): Promise<number | null> {
    if (!('taxRate' in this.prisma) || !this.prisma.taxRate) {
      return null;
    }

    // 1. Account's explicit tax zone.
    const zoneId = account?.taxZoneId ?? null;
    if (zoneId) {
      const zoneRate = await this.prisma.taxRate.findFirst({
        where: { tenantId, zoneId, isActive: true },
        orderBy: { isDefault: 'desc' },
        select: { rate: true },
      });
      if (zoneRate) return Number(zoneRate.rate);
    }

    // 2. Account's country → TaxZone.country join.
    const country = account?.country ?? null;
    if (country && 'taxZone' in this.prisma && this.prisma.taxZone) {
      const zone = await this.prisma.taxZone.findFirst({
        where: { tenantId, country: { equals: country.trim(), mode: 'insensitive' }, isActive: true },
        select: {
          rates: {
            where: { isActive: true },
            orderBy: { isDefault: 'desc' },
            take: 1,
            select: { rate: true },
          },
        },
      });
      const rate = zone?.rates?.[0]?.rate;
      if (rate !== undefined && rate !== null) return Number(rate);
    }

    // 3. Tenant-wide default rate.
    const defaultRate = await this.prisma.taxRate.findFirst({
      where: { tenantId, isDefault: true, isActive: true, zone: { isActive: true, country: null } },
      select: { rate: true },
    });
    if (defaultRate) return Number(defaultRate.rate);

    return null;
  }

  // ─── Private rule helpers ─────────────────────────────────────────────────

  /**
   * Rule 1 (feature 1) — resolves the list-price baseline. When a price book
   * entry applies to `(product, qty)`, its unit price (net of any `discountPct`)
   * replaces `Product.listPrice`. Picks the deepest applicable `minQty` tier.
   * Falls back to the catalog list price when no entry matches.
   */
  private resolveListPrice(
    product: ProductWithTiers,
    entries: PriceBookEntryRow[] | undefined,
    qty: number
  ): Decimal {
    if (!entries || entries.length === 0) return product.listPrice;
    const matching = entries
      .filter((e) => qty >= e.minQty)
      .sort((a, b) => b.minQty - a.minQty);
    if (matching.length === 0) return product.listPrice;
    const entry = matching[0];
    let price = entry.unitPrice;
    if (entry.discountPct > 0) {
      price = price.times(new Decimal(1).minus(new Decimal(entry.discountPct).div(100)));
    }
    return price;
  }

  /**
   * Margin (feature 2) — resolves the per-unit cost for each product. Prefers
   * the preferred/active `VendorProduct.costPrice`, then any active vendor cost,
   * then `Product.cost`. Products with no cost data are omitted from the map so
   * margin computation stays additive/guarded.
   */
  private async loadCostMap(
    tenantId: string,
    productIds: string[],
    productMap: Map<string, ProductWithTiers>
  ): Promise<Map<string, Decimal>> {
    const costMap = new Map<string, Decimal>();
    if (productIds.length === 0) return costMap;

    const vendorProducts = await this.prisma.vendorProduct.findMany({
      where: { tenantId, productId: { in: productIds }, isActive: true },
      orderBy: { isPreferred: 'desc' },
    });
    for (const vp of vendorProducts) {
      // First write wins → preferred vendor (orderBy desc) takes precedence.
      if (!costMap.has(vp.productId)) {
        costMap.set(vp.productId, new Decimal(vp.costPrice.toString()));
      }
    }

    // Fall back to Product.cost where no vendor cost exists.
    for (const productId of productIds) {
      if (costMap.has(productId)) continue;
      const raw = productMap.get(productId);
      if (!raw) continue;
      const productCost = await this.prisma.product.findFirst({
        where: { id: productId, tenantId },
        select: { cost: true },
      });
      if (productCost?.cost !== null && productCost?.cost !== undefined) {
        costMap.set(productId, new Decimal(productCost.cost.toString()));
      }
    }
    return costMap;
  }

  /**
   * Multi-currency (feature 3) — when the quote currency differs from the
   * tenant base currency, converts `total` using the active `ExchangeRate`
   * (respecting `effectiveFrom`/`effectiveTo`).
   *
   * Three outcomes, and the third is the point: `not-applicable` when there is no
   * distinct base currency, `converted` when a rate exists, and `missing-rate`
   * when the pair has no active rate. There is no 1:1 fallback anywhere: a base
   * total computed at 1:1 is a fabricated number, so the caller gets no base
   * figures at all and has to say why.
   */
  private async resolveBaseCurrencyConversion(
    tenantId: string,
    quoteCurrency: string,
    total: Decimal
  ): Promise<
    | { status: 'not-applicable' }
    | { status: 'converted'; baseCurrency: string; rate: Decimal; baseTotal: Decimal }
    | { status: 'missing-rate'; baseCurrency: string; from: string; to: string }
  > {
    const baseRow = await this.prisma.currency.findFirst({
      where: { tenantId, isBase: true, isActive: true },
      select: { code: true },
    });
    const baseCurrency = baseRow?.code;
    if (!baseCurrency || baseCurrency === quoteCurrency) {
      return { status: 'not-applicable' };
    }

    const now = new Date();
    const rateRow = await this.prisma.exchangeRate.findFirst({
      where: {
        tenantId,
        fromCurrency: quoteCurrency,
        toCurrency: baseCurrency,
        effectiveFrom: { lte: now },
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
      },
      orderBy: { effectiveFrom: 'desc' },
    });

    if (!rateRow) {
      // No rate, so no base figure. This used to return rate 1 and the quote
      // total relabelled as the base total, which was persisted onto the quote:
      // a number wrong by the FX factor that read as authoritative, with the
      // caveat filed under floor-price warnings where nobody looks for a
      // currency problem.
      return { status: 'missing-rate', baseCurrency, from: quoteCurrency, to: baseCurrency };
    }

    const rate = new Decimal(rateRow.rate.toString());
    return { status: 'converted', baseCurrency, rate, baseTotal: total.times(rate) };
  }

  /**
   * Rule 3 — selects the matching `PriceTier` for `qty` (deepest tier first)
   * and returns its unit price, or `null` if no tier matches.
   */
  private getVolumeTierPrice(tiers: PriceTier[], qty: number): Decimal | null {
    const matching = tiers
      .filter(
        (t) => qty >= t.minQty && (t.maxQty === null || qty <= t.maxQty)
      )
      .sort((a, b) => b.minQty - a.minQty);
    return matching.length > 0 ? matching[0].unitPrice : null;
  }

  /**
   * Rule 4 — returns the bundle discount % when every `requiredProducts` entry
   * is present in the current cart. Iterates the product's own rules only;
   * the first matching `BUNDLE` rule wins.
   */
  private checkBundleDiscount(
    _productId: string,
    allProductIds: string[],
    rules: PricingRule[]
  ): number {
    for (const rule of rules) {
      if (rule.type !== 'BUNDLE') continue;
      const required = rule.requiredProducts ?? [];
      if (required.length === 0) continue;
      if (required.every((rId) => allProductIds.includes(rId))) {
        return rule.discountPercent ?? 0;
      }
    }
    return 0;
  }

  /**
   * Rule 5 — queries the `PromoCode` table for active, in-window codes in the
   * request, filters to those applicable to `productId`, and returns the
   * deepest discount percent across the matches. Returns 0 when nothing
   * applies.
   */
  private async getPromoDiscount(
    tenantId: string,
    promoCodes: string[],
    productId: string
  ): Promise<number> {
    if (promoCodes.length === 0) return 0;
    const now = new Date();
    const candidates = await this.prisma.promoCode.findMany({
      where: {
        tenantId,
        code: { in: promoCodes },
        isActive: true,
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
    });

    let best = 0;
    for (const promo of candidates) {
      // Redemption cap.
      if (promo.maxUses !== null && promo.uses >= promo.maxUses) continue;
      // Product allow-list (empty array = applies to every product).
      if (
        promo.applicableProductIds.length > 0 &&
        !promo.applicableProductIds.includes(productId)
      ) {
        continue;
      }
      if (promo.discountPercent > best) best = promo.discountPercent;
    }
    return best;
  }

  /**
   * Rule 7 — returns the floor price for `(product, tier)` when the product
   * carries a `FLOOR` rule. Falls back to the rule's `DEFAULT` entry when the
   * tier-specific floor is absent.
   */
  private getFloorPrice(
    product: ProductWithTiers,
    tier: string
  ): Decimal | null {
    const floorRule = product.pricingRules.find((r) => r.type === 'FLOOR');
    if (!floorRule || !floorRule.floors) return null;
    const floorValue = floorRule.floors[tier] ?? floorRule.floors.DEFAULT;
    return floorValue !== undefined ? new Decimal(floorValue) : null;
  }

  /**
   * Rule 10 — BOGO computation. For every priced line whose product carries a
   * `BOGO` rule, appends a zero-priced line of `floor(qty / 2)` units.
   */
  private computeFreeItems(
    _reqItems: CpqPricingRequest['items'],
    lineItems: CpqLineItem[],
    productMap: Map<string, ProductWithTiers>
  ): CpqLineItem[] {
    const freeItems: CpqLineItem[] = [];
    for (const item of lineItems) {
      const product = productMap.get(item.productId);
      if (!product) continue;
      const bogoRule = product.pricingRules.find((r) => r.type === 'BOGO');
      if (!bogoRule) continue;
      const freeQty = Math.floor(item.quantity / 2);
      if (freeQty <= 0) continue;
      freeItems.push({
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        billingType: item.billingType,
        quantity: freeQty,
        listPrice: item.listPrice,
        unitPrice: 0,
        discountPercent: 100,
        discountAmount: item.listPrice,
        total: 0,
        taxPercent: 0,
        taxAmount: 0,
        notes: 'BOGO free item',
      });
    }
    return freeItems;
  }
}
