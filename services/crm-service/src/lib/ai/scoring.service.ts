// Explainable predictive scoring service (in-tenant, fail-open).
//
// Ties the pieces together: load a Deal/Lead + related signals → extract a
// normalized feature vector → load the tenant's ACTIVE trained model (or fall
// back to documented priors, flagged `lowData`) → predict a calibrated
// probability with per-feature contributions → translate those contributions
// into plain-language `aiInsights` + next-best-actions → persist onto the record.
//
// Also provides:
//  - detectAtRiskDeal(): explainable statistical anomaly / at-risk flag +
//    guarded `deal.at_risk` event emission (notification-service already
//    consumes deal.rotten, a sibling event).
//  - retrainModel(): trains a new AiModel version from the tenant's historical
//    won/lost (deals) or converted (leads) records, honestly gated on a minimum
//    sample size.
//
// EVERYTHING here is fail-open: a scoring error logs + skips; AI never blocks a
// deal/lead write.

import type { CrmPrisma } from '../../prisma.js';
import type { NexusProducer } from '@nexus/kafka';
import { TOPICS } from '@nexus/kafka';
import {
  predict,
  train,
  type Coefficients,
  type Standardizer,
  type FeatureContribution,
} from './logistic-model.js';
import {
  DEAL_FEATURES,
  DEAL_FEATURE_LABELS,
  DEAL_WIN_PRIORS,
  LEAD_FEATURES,
  LEAD_FEATURE_LABELS,
  LEAD_CONVERSION_PRIORS,
  extractDealFeatures,
  extractLeadFeatures,
  type DealFeatureInput,
  type LeadFeatureInput,
} from './features.js';
import { deriveMeddicGaps } from '../deal-health.engine.js';

const DAY_MS = 24 * 60 * 60 * 1000;
type ModelKind = 'deal_win' | 'lead_conversion';

/** Minimum historical rows required before we trust a trained model over priors. */
export const MIN_TRAIN_SAMPLES = 30;

export interface AiInsights {
  probability: number;
  /** 0-1 confidence in the prediction (low when on priors / thin data). */
  confidence: number;
  lowData: boolean;
  modelVersion: number | null;
  sampleSize: number;
  topFactors: Array<{
    label: string;
    direction: 'up' | 'down';
    impact: number; // approx probability-point impact, 0-100
    explanation: string;
  }>;
  nextBestActions: string[];
}

/* ─────────────────────────── model loading ──────────────────────────────── */

interface ResolvedModel {
  coefficients: Coefficients;
  standardizer?: Standardizer;
  version: number | null;
  sampleSize: number;
  lowData: boolean;
}

function priorsFor(kind: ModelKind): Coefficients {
  return kind === 'deal_win' ? { ...DEAL_WIN_PRIORS } : { ...LEAD_CONVERSION_PRIORS };
}

/**
 * Resolve the active model for a tenant+kind, or fall back to priors. Fail-open:
 * any DB error yields the priors (never throws). A model is treated as `lowData`
 * when there is no active trained row or it was trained on too few samples.
 */
async function resolveModel(
  prisma: CrmPrisma,
  tenantId: string,
  kind: ModelKind
): Promise<ResolvedModel> {
  try {
    const row = await prisma.aiModel.findFirst({
      where: { tenantId, kind, isActive: true },
      orderBy: { version: 'desc' },
    });
    if (row && row.sampleSize >= MIN_TRAIN_SAMPLES) {
      return {
        coefficients: (row.coefficients as Coefficients) ?? priorsFor(kind),
        standardizer:
          row.featureMeans && row.featureStds
            ? {
                means: row.featureMeans as Record<string, number>,
                stds: row.featureStds as Record<string, number>,
              }
            : undefined,
        version: row.version,
        sampleSize: row.sampleSize,
        lowData: false,
      };
    }
  } catch {
    /* fall through to priors */
  }
  return { coefficients: priorsFor(kind), version: null, sampleSize: 0, lowData: true };
}

/**
 * Confidence heuristic: honest, never fabricated. Priors-only ⇒ low (~0.35).
 * Trained models scale confidence with sample size (saturating), and shrink it
 * for predictions near the 0.5 decision boundary where the model is least sure.
 */
function computeConfidence(lowData: boolean, sampleSize: number, probability: number): number {
  const decisiveness = Math.abs(probability - 0.5) * 2; // 0 at 0.5, 1 at extremes
  if (lowData) return Number((0.3 + 0.1 * decisiveness).toFixed(2));
  const dataConf = Math.min(1, sampleSize / 200); // saturates at 200 samples
  return Number((0.5 + 0.35 * dataConf + 0.15 * decisiveness).toFixed(2));
}

/* ─────────────────────── insight / explanation build ────────────────────── */

function buildInsights(
  probability: number,
  contributions: FeatureContribution[],
  labels: Record<string, string>,
  model: ResolvedModel,
  extraActions: string[]
): AiInsights {
  const confidence = computeConfidence(model.lowData, model.sampleSize, probability);

  // Translate the top |contributions| into plain-language factors. We convert a
  // log-odds contribution into an approximate probability-point impact by
  // comparing p(logodds) to p(logodds - contribution) — a local, honest read of
  // "how much did this factor move the probability".
  const baseLogOdds = Math.log(probability / Math.max(1e-9, 1 - probability));
  const topFactors = contributions
    .filter((c) => Math.abs(c.contribution) > 1e-4)
    .slice(0, 5)
    .map((c) => {
      const without = baseLogOdds - c.contribution;
      const pWithout = 1 / (1 + Math.exp(-without));
      const impact = Math.round(Math.abs(probability - pWithout) * 100);
      const direction: 'up' | 'down' = c.contribution >= 0 ? 'up' : 'down';
      const label = labels[c.feature] ?? c.feature;
      const sign = direction === 'up' ? '+' : '−';
      return {
        label,
        direction,
        impact,
        explanation: `${label} ${direction === 'up' ? 'raises' : 'lowers'} the estimate (${sign}${impact}%)`,
      };
    })
    .filter((f) => f.impact > 0);

  return {
    probability: Number(probability.toFixed(4)),
    confidence,
    lowData: model.lowData,
    modelVersion: model.version,
    sampleSize: model.sampleSize,
    topFactors,
    nextBestActions: extraActions.slice(0, 3),
  };
}

/**
 * Next-best-actions from the largest NEGATIVE contributors: the factors dragging
 * the probability down are exactly where a rep should intervene. Merged with any
 * health-derived recommendations passed by the caller.
 */
function nextBestActions(
  contributions: FeatureContribution[],
  labels: Record<string, string>,
  healthRecs: string[]
): string[] {
  const actions: string[] = [];
  const negatives = contributions
    .filter((c) => c.contribution < -1e-3)
    .sort((a, b) => a.contribution - b.contribution)
    .slice(0, 3);
  for (const c of negatives) {
    const label = labels[c.feature] ?? c.feature;
    actions.push(`Improve "${label}" — it is the biggest drag on this prediction.`);
  }
  for (const rec of healthRecs) {
    if (actions.length >= 3) break;
    if (!actions.includes(rec)) actions.push(rec);
  }
  return actions.slice(0, 3);
}

/* ─────────────────────────── deal feature I/O ───────────────────────────── */

async function assembleDealFeatureInput(
  prisma: CrmPrisma,
  tenantId: string,
  dealId: string
): Promise<{ input: DealFeatureInput; healthRecs: string[] } | null> {
  const deal = await prisma.deal.findFirst({
    where: { id: dealId, tenantId, status: 'OPEN', deletedAt: null },
    include: { stage: true },
  });
  if (!deal) return null;

  const now = Date.now();
  const stageAgeDays = Math.max(0, Math.floor((now - deal.stageEnteredAt.getTime()) / DAY_MS));
  const thirtyDaysAgo = new Date(now - 30 * DAY_MS);

  const [lastActivity, activityCountLast30Days, closeDatePushCount] = await Promise.all([
    prisma.activity.findFirst({
      where: { dealId, tenantId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.activity.count({ where: { dealId, tenantId, createdAt: { gte: thirtyDaysAgo } } }),
    countCloseDatePushes(prisma, tenantId, dealId),
  ]);

  const daysSinceLastActivity = lastActivity
    ? Math.max(0, Math.floor((now - lastActivity.createdAt.getTime()) / DAY_MS))
    : null;
  const meddic = (deal.meddicicData ?? {}) as Record<string, unknown>;
  const meddicGaps = deriveMeddicGaps(meddic);

  const health: DealFeatureInput['health'] = {
    status: deal.status,
    stageAgeDays,
    rottenDays: deal.stage?.rottenDays ?? null,
    daysSinceLastActivity,
    activityCountLast30Days,
    meddicScore: deal.meddicicScore ?? null,
    dataQualityScore: deal.dataQualityScore ?? null,
    probability: deal.probability,
    stageExpectedProbability: deal.stage?.probability ?? null,
    expectedCloseDate: deal.expectedCloseDate?.toISOString() ?? null,
    closeDatePushCount,
    stageName: deal.stage?.name ?? null,
    meddicGaps,
  };

  // Reuse deal-health recommendations as health-derived next-best-actions.
  const { computeDealHealth } = await import('../deal-health.engine.js');
  const healthRecs = computeDealHealth(health).recommendations;

  const input: DealFeatureInput = {
    status: deal.status,
    probability: deal.probability,
    meddicScore: deal.meddicicScore ?? null,
    dataQualityScore: deal.dataQualityScore ?? null,
    amount: deal.amount ? Number(deal.amount) : null,
    competitorCount: Array.isArray(deal.competitors) ? deal.competitors.length : 0,
    createdAt: deal.createdAt,
    updatedAt: deal.updatedAt,
    meddic,
    health,
  };
  return { input, healthRecs };
}

/** Local copy of deals.service close-date-push counter (fail-open). */
async function countCloseDatePushes(
  prisma: CrmPrisma,
  tenantId: string,
  dealId: string
): Promise<number> {
  try {
    const changes = await prisma.fieldChangeLog.findMany({
      where: { tenantId, objectType: 'deal', objectId: dealId, fieldName: 'expectedCloseDate' },
      orderBy: { changedAt: 'asc' },
      select: { oldValue: true, newValue: true },
    });
    let pushes = 0;
    for (const change of changes) {
      if (!change.oldValue || !change.newValue) continue;
      const oldTime = new Date(change.oldValue).getTime();
      const newTime = new Date(change.newValue).getTime();
      if (Number.isFinite(oldTime) && Number.isFinite(newTime) && newTime > oldTime) pushes += 1;
    }
    return pushes;
  } catch {
    return 0;
  }
}

/* ─────────────────────────── public: score deal ─────────────────────────── */

export interface ScoreResult {
  probability: number;
  aiScore: number;
  insights: AiInsights;
}

/**
 * Score a single deal's win probability and persist the result. Fail-open:
 * returns null (and writes nothing) on any error or if the deal is missing /
 * closed. Idempotent.
 */
export async function scoreDeal(
  prisma: CrmPrisma,
  tenantId: string,
  dealId: string
): Promise<ScoreResult | null> {
  try {
    const assembled = await assembleDealFeatureInput(prisma, tenantId, dealId);
    if (!assembled) return null;

    const features = extractDealFeatures(assembled.input);
    const model = await resolveModel(prisma, tenantId, 'deal_win');
    const prediction = predict(features, model.coefficients, model.standardizer);

    const actions = model.lowData || !model.sampleSize ? assembled.healthRecs : nextBestActions(prediction.contributions, DEAL_FEATURE_LABELS, assembled.healthRecs);
    const insights = buildInsights(
      prediction.probability,
      prediction.contributions,
      DEAL_FEATURE_LABELS,
      model,
      actions
    );
    const aiScore = Math.round(prediction.probability * 100);

    // A projection is not a business edit. Viewing a deal must not invalidate
    // pending approvals or move its revision. Skip stale predictions if the
    // seller edited it while inference was running.
    const updatedAt = assembled.input.updatedAt;
    const saved = await prisma.deal.updateMany({
      where: { id: dealId, tenantId, updatedAt },
      data: {
        updatedAt,
        aiWinProbability: insights.probability,
        aiScore,
        aiInsights: insights as unknown as object,
        aiScoredAt: new Date(),
      },
    });
    if (saved.count !== 1) return null;
    return { probability: insights.probability, aiScore, insights };
  } catch (err) {
    console.warn('[ai-scoring] scoreDeal failed; skipping', { dealId, err });
    return null;
  }
}

/* ─────────────────────────── lead feature I/O ───────────────────────────── */

async function assembleLeadFeatureInput(
  prisma: CrmPrisma,
  tenantId: string,
  leadId: string
): Promise<(LeadFeatureInput & { updatedAt: Date }) | null> {
  // Preserve the prediction that predates the outcome, including on late event replays.
  const lead = await prisma.lead.findFirst({
    where: { id: leadId, tenantId, deletedAt: null, convertedAt: null, status: { notIn: ['CONVERTED', 'UNQUALIFIED'] } },
  });
  if (!lead) return null;

  const now = Date.now();
  const [lastActivity, activityCount] = await Promise.all([
    prisma.activity.findFirst({
      where: { leadId, tenantId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.activity.count({ where: { leadId, tenantId } }),
  ]);
  const daysSinceLastActivity = lastActivity
    ? Math.max(0, Math.floor((now - lastActivity.createdAt.getTime()) / DAY_MS))
    : null;

  return {
    updatedAt: lead.updatedAt,
    score: lead.score ?? null,
    dataQualityScore: lead.dataQualityScore ?? null,
    email: lead.email ?? null,
    phone: lead.phone ?? null,
    company: lead.company ?? null,
    industry: lead.industry ?? null,
    annualRevenue: lead.annualRevenue ? Number(lead.annualRevenue) : null,
    employeeCount: lead.employeeCount ?? null,
    source: lead.source ?? null,
    createdAt: lead.createdAt,
    daysSinceLastActivity,
    activityCount,
  };
}

/** Score a lead's conversion probability and persist. Fail-open + idempotent. */
export async function scoreLead(
  prisma: CrmPrisma,
  tenantId: string,
  leadId: string
): Promise<ScoreResult | null> {
  try {
    const input = await assembleLeadFeatureInput(prisma, tenantId, leadId);
    if (!input) return null;

    const features = extractLeadFeatures(input);
    const model = await resolveModel(prisma, tenantId, 'lead_conversion');
    const prediction = predict(features, model.coefficients, model.standardizer);

    const actions = model.lowData || !model.sampleSize ? [] : nextBestActions(prediction.contributions, LEAD_FEATURE_LABELS, []);
    const insights = buildInsights(
      prediction.probability,
      prediction.contributions,
      LEAD_FEATURE_LABELS,
      model,
      actions
    );
    const aiScore = Math.round(prediction.probability * 100);

    const saved = await prisma.lead.updateMany({
      where: { id: leadId, tenantId, updatedAt: input.updatedAt, deletedAt: null, convertedAt: null,
        status: { notIn: ['CONVERTED', 'UNQUALIFIED'] } },
      data: {
        updatedAt: input.updatedAt,
        aiConversionProbability: insights.probability,
        aiScore,
        aiInsights: insights as unknown as object,
        aiScoredAt: new Date(),
      },
    });
    if (saved.count !== 1) return null;
    return { probability: insights.probability, aiScore, insights };
  } catch (err) {
    console.warn('[ai-scoring] scoreLead failed; skipping', { leadId, err });
    return null;
  }
}

/* ───────────────────── at-risk / anomaly detection ──────────────────────── */

export interface AtRiskResult {
  atRisk: boolean;
  reasons: string[];
  /** Per-signal z-scores vs the tenant's active-deal distribution. */
  anomalies: Array<{ signal: string; value: number; z: number; explanation: string }>;
}

/**
 * Explainable at-risk detection for a deal. Combines:
 *  - z-score anomalies vs the tenant's OPEN-deal feature distribution (unusual
 *    inactivity, unusually stalled), and
 *  - threshold rules (long inactivity, repeated close-date pushes, overdue).
 * Emits a guarded `deal.at_risk` event when newly at-risk. Fail-open.
 */
export async function detectAtRiskDeal(
  prisma: CrmPrisma,
  tenantId: string,
  dealId: string,
  producer?: NexusProducer
): Promise<AtRiskResult> {
  const empty: AtRiskResult = { atRisk: false, reasons: [], anomalies: [] };
  try {
    const deal = await prisma.deal.findFirst({
      where: { id: dealId, tenantId },
      include: { stage: true },
    });
    if (!deal || deal.status !== 'OPEN') return empty;

    const now = Date.now();
    const [lastActivity, closeDatePushCount, cohort] = await Promise.all([
      prisma.activity.findFirst({
        where: { dealId, tenantId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      countCloseDatePushes(prisma, tenantId, dealId),
      prisma.deal.findMany({
        where: { tenantId, status: 'OPEN' },
        select: { stageEnteredAt: true, probability: true },
        take: 500,
      }),
    ]);

    const daysSinceLastActivity = lastActivity
      ? Math.floor((now - lastActivity.createdAt.getTime()) / DAY_MS)
      : Math.floor((now - deal.stageEnteredAt.getTime()) / DAY_MS);
    const idleDays = Math.floor((now - deal.stageEnteredAt.getTime()) / DAY_MS);

    // Cohort distributions for z-scoring (idle days + probability).
    const idleValues = cohort.map((d) => Math.floor((now - d.stageEnteredAt.getTime()) / DAY_MS));
    const probValues = cohort.map((d) => d.probability ?? 0);
    const z = (v: number, arr: number[]): number => {
      if (arr.length < 5) return 0;
      const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
      const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
      const std = Math.sqrt(variance);
      return std < 1e-9 ? 0 : (v - mean) / std;
    };

    const anomalies: AtRiskResult['anomalies'] = [];
    const reasons: string[] = [];

    const idleZ = z(idleDays, idleValues);
    if (idleZ >= 2) {
      anomalies.push({
        signal: 'stage_idle',
        value: idleDays,
        z: Number(idleZ.toFixed(2)),
        explanation: `Idle ${idleDays}d — ${idleZ.toFixed(1)}σ above the tenant's open-deal norm.`,
      });
      reasons.push('Velocity has stalled far beyond the tenant norm.');
    }

    const probZ = z(deal.probability ?? 0, probValues);
    if (probZ <= -1.5) {
      anomalies.push({
        signal: 'low_probability',
        value: deal.probability ?? 0,
        z: Number(probZ.toFixed(2)),
        explanation: `Probability ${deal.probability ?? 0}% is unusually low for this pipeline.`,
      });
    }

    // Threshold rules (independent of cohort size).
    if (daysSinceLastActivity >= 21) reasons.push(`No activity in ${daysSinceLastActivity} days.`);
    if (closeDatePushCount >= 2) reasons.push(`Close date pushed ${closeDatePushCount} times.`);
    if (
      deal.expectedCloseDate &&
      deal.expectedCloseDate.getTime() < now
    ) {
      reasons.push('Close date is overdue while the deal is still open.');
    }
    const rottenDays = deal.stage?.rottenDays ?? null;
    if (rottenDays != null && rottenDays > 0 && idleDays >= rottenDays) {
      reasons.push(`Idle ${idleDays}d exceeds the stage rot limit of ${rottenDays}d.`);
    }

    const atRisk = reasons.length > 0 || anomalies.length > 0;

    if (atRisk && producer) {
      try {
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.at_risk',
          tenantId,
          payload: {
            dealId: deal.id,
            ownerId: deal.ownerId,
            accountId: deal.accountId,
            stageId: deal.stageId,
            reasons,
            anomalies,
            idleDays,
            daysSinceLastActivity,
            detectedAt: new Date().toISOString(),
          },
        });
      } catch {
        /* never let a publish failure abort detection */
      }
    }

    return { atRisk, reasons, anomalies };
  } catch (err) {
    console.warn('[ai-scoring] detectAtRiskDeal failed; skipping', { dealId, err });
    return empty;
  }
}

/* ─────────────────────────────── retrain ────────────────────────────────── */

export interface RetrainResult {
  trained: boolean;
  activated: boolean;
  reason: string;
  kind: ModelKind;
  version: number | null;
  sampleSize: number;
  metrics: {
    auc: number; logloss: number; accuracy: number; positiveRate: number;
    mode: 'manual' | 'candidate'; cohort: string; holdout: number; holdoutAccuracy: number;
    holdoutBrier: number; baselineBrier: number; holdoutPositiveRate: number;
    outcomeShift: number; activationBlock: string | null;
  } | null;
}

/**
 * Retrain a tenant's model for `kind` from its historical outcomes and activate
 * the new version. Honestly gated: below {@link MIN_TRAIN_SAMPLES} labelled rows
 * (or single-class data) it keeps the priors and reports why. Tenant-scoped —
 * one tenant's data never trains another's. Fail-open.
 */
export async function retrainModel(
  prisma: CrmPrisma,
  tenantId: string,
  kind: ModelKind,
  mode: 'manual' | 'candidate' = 'manual'
): Promise<RetrainResult> {
  const fail = (reason: string): RetrainResult => ({
    trained: false, activated: false,
    reason,
    kind,
    version: null,
    sampleSize: 0,
    metrics: null,
  });
  try {
    const last = await prisma.aiModel.findFirst({
      where: { tenantId, kind }, orderBy: { version: 'desc' }, select: { version: true, trainedAt: true },
    });
    if (mode === 'candidate' && last && Date.now() - last.trainedAt.getTime() < 7 * DAY_MS) {
      return fail('Model refreshed within the past week.');
    }
    const rows: Array<Record<string, number>> = [];
    const labels: number[] = [];

    if (kind === 'deal_win') {
      const deals = await prisma.deal.findMany({
        where: { tenantId, deletedAt: null, isWorkspaceSample: false, status: { in: ['WON', 'LOST'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { stage: true },
        take: 5000,
      });
      for (const deal of deals) {
        const meddic = (deal.meddicicData ?? {}) as Record<string, unknown>;
        const stageAgeDays = Math.max(
          0,
          Math.floor((deal.updatedAt.getTime() - deal.stageEnteredAt.getTime()) / DAY_MS)
        );
        const features = extractDealFeatures({
          status: deal.status,
          probability: deal.probability,
          meddicScore: deal.meddicicScore ?? null,
          dataQualityScore: deal.dataQualityScore ?? null,
          amount: deal.amount ? Number(deal.amount) : null,
          competitorCount: Array.isArray(deal.competitors) ? deal.competitors.length : 0,
          createdAt: deal.createdAt,
          updatedAt: deal.updatedAt,
          meddic,
          health: {
            status: deal.status,
            stageAgeDays,
            rottenDays: deal.stage?.rottenDays ?? null,
            daysSinceLastActivity: null,
            activityCountLast30Days: 0,
            meddicScore: deal.meddicicScore ?? null,
            dataQualityScore: deal.dataQualityScore ?? null,
            probability: deal.probability,
            stageExpectedProbability: deal.stage?.probability ?? null,
            expectedCloseDate: deal.expectedCloseDate?.toISOString() ?? null,
            closeDatePushCount: 0,
            stageName: deal.stage?.name ?? null,
          },
        });
        rows.push(features);
        labels.push(deal.status === 'WON' ? 1 : 0);
      }
    } else {
      // lead_conversion: labelled = CONVERTED (1) vs UNQUALIFIED (0).
      const leads = await prisma.lead.findMany({
        where: { tenantId, deletedAt: null, status: { in: ['CONVERTED', 'UNQUALIFIED'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 5000,
      });
      for (const lead of leads) {
        const features = extractLeadFeatures({
          score: lead.score ?? null,
          dataQualityScore: lead.dataQualityScore ?? null,
          email: lead.email ?? null,
          phone: lead.phone ?? null,
          company: lead.company ?? null,
          industry: lead.industry ?? null,
          annualRevenue: lead.annualRevenue ? Number(lead.annualRevenue) : null,
          employeeCount: lead.employeeCount ?? null,
          source: lead.source ?? null,
          createdAt: lead.createdAt,
          daysSinceLastActivity: null,
          activityCount: 0,
        });
        rows.push(features);
        labels.push(lead.status === 'CONVERTED' ? 1 : 0);
      }
    }

    if (rows.length < MIN_TRAIN_SAMPLES) {
      return fail(`Only ${rows.length} labelled records. Need ${MIN_TRAIN_SAMPLES} training examples after withholding the newest fifth. No change.`);
    }
    const positives = labels.filter((l) => l === 1).length;
    if (positives === 0 || positives === labels.length) {
      return fail('Historical data contains only one outcome. No change.');
    }

    const featureNames = kind === 'deal_win' ? [...DEAL_FEATURES] : [...LEAD_FEATURES];
    const priors = priorsFor(kind);
    // Newest creation cohort is withheld. Closed-stage probabilities expose
    // the label, so neither manual nor scheduled fits may learn from them.
    // Age at retraining and terminal stage history are also unavailable as
    // they would have been seen at the time of the prediction. Retrospective
    // metrics are diagnostics only; point-in-time evidence is needed to ship.
    const holdout = Math.floor(rows.length / 5);
    const trainingLabels = labels.slice(holdout);
    if (trainingLabels.length < MIN_TRAIN_SAMPLES || new Set(trainingLabels).size < 2) {
      return fail('Insufficient mixed training outcomes after holdout.');
    }
    // Historical activity was not captured at decision time. Serving live
    // activity on constant training columns would apply unevaluated priors.
    const excluded = new Set(['stageProbability', 'stageProgress', 'closeDateHealth', 'dealAgeDays', 'leadAgeDays',
      'activityRecency', 'activityFrequency', 'activityCount']);
    const columns = featureNames.filter(name => !excluded.has(name));
    const result = train(rows.slice(holdout), trainingLabels, columns, { priors });
    let correct = 0;
    let squaredError = 0;
    let baselineError = 0;
    let holdoutPositives = 0;
    for (let i = 0; i < holdout; i++) {
      const prediction = predict(rows[i]!, result.coefficients, result.standardizer);
      if (Number(prediction.probability >= 0.5) === labels[i]) correct++;
      squaredError += (prediction.probability - labels[i]!) ** 2;
      baselineError += (result.metrics.positiveRate - labels[i]!) ** 2;
      holdoutPositives += labels[i]!;
    }
    // A fit can finish without being safe to serve. Keep even a rejected
    // evaluation in the tenant history so teams can inspect distribution shifts.
    const holdoutBrier = squaredError / holdout;
    const baselineBrier = baselineError / holdout;
    const activationBlock = holdoutPositives === 0 || holdoutPositives === holdout
      ? 'The held-out records contain only one outcome.'
      : !Number.isFinite(holdoutBrier) || !(holdoutBrier < baselineBrier)
        ? 'The model did not beat the training-rate baseline on the held-out records.'
        : null;
    const activate = mode === 'manual' && !activationBlock;
    const metrics = {
      ...result.metrics, mode, holdout, holdoutAccuracy: correct / holdout,
      holdoutBrier, cohort: 'latest_created',
      baselineBrier, holdoutPositiveRate: holdoutPositives / holdout,
      outcomeShift: holdoutPositives / holdout - result.metrics.positiveRate, activationBlock,
    };
    const version = (last?.version ?? 0) + 1;
    await prisma.$transaction(async tx => {
      let previousActiveId: string | null = null;
      if (activate) {
        const previous = await tx.aiModel.findFirst({
          where: { tenantId, kind, isActive: true }, orderBy: { version: 'desc' }, select: { id: true },
        });
        previousActiveId = previous?.id ?? null;
        const retired = await tx.aiModel.updateMany({
          where: { tenantId, kind, isActive: true },
          data: { isActive: false },
        });
        if (retired.count !== (previous ? 1 : 0)) throw new Error('Active model changed during training.');
      }
      await tx.aiModel.create({
        data: {
          tenantId,
          kind,
          version,
          coefficients: result.coefficients as unknown as object,
          featureMeans: result.standardizer.means as unknown as object,
          featureStds: result.standardizer.stds as unknown as object,
          sampleSize: result.sampleSize,
          metrics: activate ? { ...metrics, previousActiveId } : metrics,
          isActive: activate,
          trainedAt: new Date(),
        },
      });
    }, { isolationLevel: 'Serializable' });

    return {
      trained: true, activated: activate,
      reason: activationBlock ? `Kept v${version} inactive. ${activationBlock}`
        : `Trained v${version} on ${result.sampleSize} records.`,
      kind,
      version,
      sampleSize: result.sampleSize,
      metrics,
    };
  } catch (err) {
    console.warn('[ai-scoring] retrainModel failed', { kind, err });
    return fail('Training failed unexpectedly; kept existing model.');
  }
}

/** Restore only the predecessor recorded by this activation. Candidates never qualify. */
export async function rollbackModel(prisma: CrmPrisma, tenantId: string, activeId: string, actor: string) {
  return prisma.$transaction(async tx => {
    const current = await tx.aiModel.findFirst({ where: { tenantId, id: activeId, isActive: true } });
    const metrics = current?.metrics as Record<string, unknown> | null;
    if (!current || metrics?.mode !== 'manual' || !('previousActiveId' in metrics)) return null;
    const activeCount = await tx.aiModel.count({ where: { tenantId, kind: current.kind, isActive: true } });
    if (activeCount !== 1) return null;
    const previousId = metrics.previousActiveId;
    if (previousId !== null && (typeof previousId !== 'string' || !previousId)) return null;
    const previous = previousId ? await tx.aiModel.findFirst({
      where: { tenantId, kind: current.kind, id: previousId, isActive: false, version: { lt: current.version } },
    }) : null;
    if (previousId && (!previous || (previous.metrics as Record<string, unknown> | null)?.mode === 'candidate')) return null;
    const retired = await tx.aiModel.updateMany({
      where: { tenantId, id: activeId, isActive: true },
      data: { isActive: false, metrics: { ...metrics, rolledBackAt: new Date().toISOString(), rolledBackBy: actor } as object },
    });
    if (retired.count !== 1) return null;
    if (previous) {
      const restored = await tx.aiModel.updateMany({
        where: { tenantId, kind: current.kind, id: previous.id, isActive: false }, data: { isActive: true },
      });
      if (restored.count !== 1) throw new Error('Previous model changed during rollback.');
    }
    return { kind: current.kind, restoredVersion: previous?.version ?? null };
  }, { isolationLevel: 'Serializable' }).catch((err: unknown) => {
    // A concurrent rollback/activation invalidates the version the admin saw.
    // Return MODEL_CHANGED rather than retrying against a different predecessor.
    if ((err as { code?: string } | null)?.code === 'P2034') return null;
    throw err;
  });
}
