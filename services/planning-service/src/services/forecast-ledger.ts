import { writablePeriod } from '../lib/forecast-period.js';
import { Decimal } from 'decimal.js';
import { resolveRecordScope } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { PlanningPrisma } from '../prisma.js';
import { fetchOrgChart, findNode, collectSubtree, type OrgNode } from '../lib/org-subtree.js';

export class LedgerError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

type CrmRow = {
  ownerId: string; ownerName: string; commitTotal: number; bestCaseTotal: number;
  pipelineTotal: number; weighted: number; aiWeighted: number; closed: number;
  wonByCurrency?: Record<string, number>;
  excludedFx?: { open: number; won: number };
};
type CrmSummary = {
  wonSince?: string;
  data: CrmRow[]; baseCurrency: string | null; fxAsOf: string | null; fxRates?: Record<string,string>;
  fxEvidence?: Record<string, { rate: string; source: string | null; effectiveFrom: string | null; effectiveTo: string | null }>;
  asOf: string; unresolved?: Record<string, number>; scopedOwners?: string[];
};

export function canonicalPeriod(key: string, now = new Date()) {
  if (/^20\d\d(?:-(?:Q[1-4]|0[1-9]|1[0-2]))?$/.test(key)) return key;
  if (/^Q[1-4]-20\d\d$/.test(key)) return key.slice(3) + '-' + key.slice(0,2);
  if (key === 'this_year') return String(now.getUTCFullYear());
  if (key === 'this_month') return now.toISOString().slice(0,7);
  if (key === 'this_quarter' || key === 'next_quarter') {
    const q = Math.floor(now.getUTCMonth()/3) + Number(key === 'next_quarter');
    return (now.getUTCFullYear() + Math.floor(q/4)) + '-Q' + (q%4+1);
  }
  throw new LedgerError(400, 'Choose a valid month, quarter or year');
}

// The effective grant is the intersection of report and source access.
export function ledgerScope(jwt: JwtPayload) {
  const permissions = jwt.permissions ?? [];
  const deals = resolveRecordScope(permissions, 'deals:read');
  const reports = resolveRecordScope(permissions, 'reports:read');
  if (!deals || !reports || deals === 'own' || reports === 'own') {
    throw new LedgerError(403, 'Team report and deal access required');
  }
  return deals === 'all' && reports === 'all' ? 'all' : 'team';
}

function scopedChart(roots: OrgNode[], jwt: JwtPayload) {
  if (ledgerScope(jwt) === 'all') return { chart: roots, owners: null };
  const root = findNode(roots, jwt.sub);
  if (!root) throw new LedgerError(503, 'Reporting team unavailable');
  const owners = new Set<string>();
  collectSubtree(root, owners);
  return { chart: [root], owners };
}

async function readCrm(jwt: JwtPayload, period: string, authorization: string, wonSince?: string): Promise<CrmSummary> {
  const base = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/(?:\/api\/v1)?\/?$/, '');
  try {
    const response = await fetch(base + '/api/v1/forecast/rep-summary?periodKey=' + period + (wonSince ? '&wonSince=' + encodeURIComponent(wonSince) : ''), {
      headers: { authorization, 'x-tenant-id': jwt.tenantId }, signal: AbortSignal.timeout(10000),
    });
    if (response.status === 403 || response.status === 401) throw new LedgerError(response.status, 'No access to team forecast');
    const body = await response.json() as CrmSummary;
    if (response.ok && Array.isArray(body?.data) && (body as {success?:boolean}).success !== false) return body;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
  }
  throw new LedgerError(503, 'CRM forecast unavailable');
}

type LedgerDb = Pick<PlanningPrisma, 'quota' | 'quotaPlan' | 'forecastSubmission' | 'forecastOverride'>;
type Target = { amount: number; currency: string; quotaId: string | null; updatedAt: Date };
async function targetsFor(prisma: LedgerDb, tenantId: string, period: string, visible: Set<string> | null) {
  const scope = visible ? { ownerId: { in: [...visible] } } : {};
  const targets = new Map<string, Target>();
  // Older plans have no month. A quarter must never stand in for a month.
  if (!/^\d{4}-\d\d$/.test(period)) {
    const plan = await prisma.quotaPlan.findFirst({
      where: { tenantId, year: Number(period.slice(0,4)), quarter: Number(period[6]) || null, type: 'REVENUE', isActive: true },
      include: { targets: { where: { tenantId, ...scope } } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    for (const row of plan?.targets ?? []) {
      targets.set(row.ownerId, { amount: Number(row.targetValue), currency: row.currency ?? plan!.currency, quotaId: null, updatedAt: row.updatedAt });
    }
  }
  const quotas = await prisma.quota.findMany({ where: { tenantId, period, ownerType: 'USER', ...scope } });
  for (const row of quotas) {
    targets.set(row.ownerId, { amount: Number(row.targetAmount), currency: row.currency, quotaId: row.id, updatedAt: row.updatedAt });
  }
  return targets;
}

async function liveLedger(prisma: LedgerDb, jwt: JwtPayload, period: string, roots: OrgNode[], crm: CrmSummary | null, personal = false) {
  const { tenantId } = jwt;
  const scoped = personal ? { chart: [], owners: new Set([jwt.sub]) } : scopedChart(roots, jwt);
  const chart = scoped.chart;
  let owners = scoped.owners;
  const degradedReasons: string[] = [];
  if (!roots.length) degradedReasons.push('Org chart unavailable');
  if (!crm) degradedReasons.push('CRM unavailable');
  // A live CRM response should have been assembled during this read. Show
  // delayed projections explicitly and keep them out of a new frozen ledger.
  if (crm && (!Number.isFinite(Date.parse(crm.asOf)) || Date.now() - Date.parse(crm.asOf) > 300_000)) {
    degradedReasons.push('CRM snapshot delayed or missing a source timestamp');
  }
  // CRM resolves deal visibility separately. Never manufacture zeroes for owners
  // that dropped out of that read (org outage or transfer between requests).
  const crmOwners = crm?.scopedOwners ? new Set(crm.scopedOwners) : null;
  if (!crm && !isWorkspaceAdmin(jwt)) throw new LedgerError(503, 'CRM visibility unavailable');
  if (crmOwners) {
    owners = owners ? new Set([...owners].filter(id => crmOwners.has(id))) : crmOwners;
  }
  const visible = (id: string) => !owners || owners.has(id);
  const [targets, submissions, overrides] = await Promise.all([
    targetsFor(prisma, tenantId, period, owners),
    prisma.forecastSubmission.findMany({ where: { tenantId, period, ...(owners && { ownerId: { in: [...owners] } }) } }),
    prisma.forecastOverride.findMany({ where: { tenantId, periodKey: period, scopePipelineId: '', ...(owners && { repId: { in: [...owners] } }) } }),
  ]);
  const submitted = new Map(submissions.map(row => [row.ownerId, row]));
  const adjusted = new Map(overrides.map(row => [row.repId, row]));
  const deals = new Map<string, CrmRow>();
  for (const row of crm?.data ?? []) {
    const id = row.ownerId || '';
    if (!visible(id)) continue;
    if (deals.has(id)) throw new LedgerError(503, 'Duplicate forecast owner');
    deals.set(id, row);
  }
  const names = new Map<string,string>();
  function visit(node: OrgNode) {
    if (names.has(node.userId)) return;
    names.set(node.userId, node.name || 'Team member');
    node.directReports?.forEach(visit);
  }
  chart.forEach(visit);
  const currency = crm?.baseCurrency || null;
  if (crm && !currency) degradedReasons.push('Base currency unavailable');
  const ids = new Set([...deals.keys(), ...targets.keys(), ...submitted.keys()]);
  const allocated = (id: string) => Boolean(id.trim()) && id.toLowerCase() !== 'unassigned';
  const rows = [...ids].filter(visible).map(id => {
    const source = deals.get(id);
    const submission = submitted.get(id);
    const override = submission && adjusted.get(id);
    const target = targets.get(id);
    const quota = target?.amount ?? null;
    const excluded = source?.excludedFx ?? { open: 0, won: 0 };
    const complete = crm && currency && !excluded.open;
    const live = (field: 'pipelineTotal' | 'weighted' | 'commitTotal' | 'bestCaseTotal' | 'aiWeighted') =>
      !complete ? null : !source ? 0 : Number.isFinite(source[field]) ? source[field] : null;
    const repCommit = submission ? Number(submission.commitAmount) : live('commitTotal');
    const managerOverride = override ? Number(override.overrideValue) : null;
    const actual = !currency || excluded.won ? null : !source ? 0 : Number.isFinite(source.closed) ? source.closed : null;
    const comparable = target?.currency === currency;
    const attainment = comparable && actual != null && quota != null && quota > 0
      ? new Decimal(actual).div(quota).mul(100).toDecimalPlaces(2).toNumber() : null;
    return {
      repId: id, repName: !allocated(id) ? 'Unassigned' : names.get(id) ?? source?.ownerName ?? 'Team member',
      submitted: Boolean(submission), submittedAt: submission?.submittedAt ?? null,
      repCommit, weightedCommit: repCommit, managerOverride, override: managerOverride,
      finalForecast: managerOverride ?? repCommit, overrideNote: override?.note ?? null,
      adjustedAt: override?.updatedAt ?? null, adjustedBy: override?.managerId ?? null, adjustmentDelta: managerOverride != null && repCommit != null
        ? new Decimal(managerOverride).minus(repCommit).toNumber() : 0,
      bestCase: submission ? Number(submission.bestCaseAmount) : live('bestCaseTotal'),
      pipeline: submission ? Number(submission.pipelineAmount) : live('pipelineTotal'),
      openPipeline: live('pipelineTotal'), weighted: live('weighted'), aiWeighted: live('aiWeighted'),
      quota, quotaCurrency: target?.currency ?? null, quotaId: target?.quotaId ?? null,
      quotaUpdatedAt: target?.updatedAt ?? null, actual, attainment, excludedFx: excluded,
      reason: !crm ? 'CRM unavailable' : !currency ? 'Base currency unavailable' :
        excluded.won ? 'Missing FX for won deals' : actual == null ? 'Actual unavailable' :
        target && !comparable ? 'Quota currency differs from base currency' : null,
    };
  });
  if (rows.some(row => row.excludedFx.open || row.excludedFx.won)) degradedReasons.push('Missing exchange rates');
  if (rows.some(row => row.reason && row.quota != null)) degradedReasons.push('Some attainment values are unavailable');
  return {
    freezeExceptions: [] as FreezeException[], period, chart, baseCurrency: currency, fxAsOf: crm?.fxAsOf ?? null, fxRates: crm?.fxRates ?? {},
    fxEvidence: crm?.fxEvidence ?? {},
    asOf: crm?.asOf ?? null, readAt: new Date().toISOString(), degradedReasons, crmAvailable: Boolean(crm),
    reps: rows.filter(row => allocated(row.repId)), unassigned: rows.filter(row => !allocated(row.repId)),
  };
}

type FreezeException = { key: string; repId: string; reason: string; actorId: string };
export type Ledger = Awaited<ReturnType<typeof liveLedger>>;
export type RepRow = Ledger['reps'][number];

// Only quota holders, submitters and owners of live sales figures participate.
// A leaf in the org chart can also be an auditor or a support specialist.
export function checkCoverage(ledger: Ledger) {
  const expected = new Map<string, string>();
  const byId = new Map(ledger.reps.map(row => [row.repId, row]));
  ledger.reps.forEach(row => expected.set(row.repId, row.repName));
  const missing = [...expected].flatMap(([repId, repName]) => {
    const row = byId.get(repId);
    const gaps = [];
    if (!row?.submitted) gaps.push('submission');
    if (!row?.quota || row.quota <= 0 || row.quotaCurrency !== ledger.baseCurrency) gaps.push('comparable quota');
    if (!gaps.length) return [];
    const key = JSON.stringify([repId, ...gaps]);
    return [{ repId, repName, gaps, key }];
  });
  return { expected: expected.size, missing };
}

function isWorkspaceAdmin(jwt: JwtPayload) {
  return jwt.roles?.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN');
}

// Price the same accessible wins at the captured rates, independent of spot
// movements. The comparison uses native subtotals rounded once per seller,
// while the live "closed" amount remains CRM's line-rounded figure.
function frozenBookings(ledger: Ledger, row: CrmRow | undefined) {
  if (!row) return new Decimal(0);
  if (!row.wonByCurrency || !ledger.baseCurrency) return null;
  let sum = new Decimal(0);
  const entries = Object.entries(row.wonByCurrency);
  if (!entries.length && row.closed !== 0) return null;
  for (const [code, amount] of entries) {
    if (!/^[A-Z]{3}$/.test(code) || !Number.isFinite(amount)) return null;
    const rate = code === ledger.baseCurrency ? '1' : ledger.fxRates?.[code];
    if (!rate || !Number.isFinite(Number(rate)) || Number(rate) <= 0) return null;
    sum = sum.plus(new Decimal(amount).mul(rate));
  }
  const digits = ['KWD','BHD','OMR','JOD','TND'].includes(ledger.baseCurrency) ? 3 :
    ['JPY','KRW'].includes(ledger.baseCurrency) ? 0 : 2;
  return sum.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP);
}

// Evaluate only submitted open commitments captured before the period ended.
// Current CRM attribution is explicitly separate from the immutable frozen totals.
export function evaluateCommitments(ledger: Ledger, frozenAt: Date, source: CrmSummary, now = new Date()) {
  const cutoff = frozenAt.toISOString();
  const asOf = Date.parse(source.asOf);
  const fxTime = Date.parse(source.fxAsOf ?? '');
  if (writablePeriod(ledger.period, now) || !writablePeriod(ledger.period, frozenAt) ||
      !ledger.baseCurrency || source.baseCurrency !== ledger.baseCurrency ||
      source.wonSince !== cutoff || !Number.isFinite(asOf) || !Number.isFinite(fxTime) ||
      writablePeriod(ledger.period, new Date(asOf)) || asOf > now.getTime() + 60_000 ||
      now.getTime() - asOf > 300_000) return null;
  const owners = source.scopedOwners ? new Set(source.scopedOwners) : null;
  const byOwner = new Map(source.data.map(row => [row.ownerId, row]));
  if (byOwner.size !== source.data.length) return null;
  const rows = [];
  let sellerError = new Decimal(0);
  let managerError = new Decimal(0);
  let actual = new Decimal(0);
  let frozenTotal: Decimal | null = new Decimal(0);
  for (const rep of ledger.reps) {
    if (!rep.submitted || rep.repCommit == null || rep.finalForecast == null ||
        !Number.isFinite(rep.repCommit) || !Number.isFinite(rep.finalForecast) ||
        (owners && !owners.has(rep.repId))) continue;
    const result = byOwner.get(rep.repId);
    if (result && (result.excludedFx?.won !== 0 || !Number.isFinite(result.closed))) continue;
    const won = result?.closed ?? 0;
    const atFreeze = frozenBookings(ledger, result);
    frozenTotal = frozenTotal && atFreeze ? frozenTotal.plus(atFreeze) : null;
    const sellerDelta = new Decimal(rep.repCommit).minus(won);
    const managerDelta = new Decimal(rep.finalForecast).minus(won);
    actual = actual.plus(won);
    sellerError = sellerError.plus(sellerDelta.abs());
    managerError = managerError.plus(managerDelta.abs());
    rows.push({ repId: rep.repId, won, wonAtFrozenRates: atFreeze?.toNumber() ?? null, sellerDelta: sellerDelta.toNumber(), managerDelta: managerDelta.toNumber() });
  }
  if (!rows.length) return null;
  const wape = (error: Decimal) => actual.gt(0) ? error.div(actual).mul(100).toDecimalPlaces(2).toNumber() : null;
  return { rows, excluded: ledger.reps.length - rows.length, won: actual.toNumber(),
    wonAtFrozenRates: frozenTotal?.toNumber() ?? null,
    sellerAbsoluteError: sellerError.toNumber(), managerAbsoluteError: managerError.toNumber(),
    sellerWape: wape(sellerError), managerWape: wape(managerError),
    asOf: source.asOf, fxAsOf: source.fxAsOf, wonSince: cutoff };
}

export async function readLedger(prisma: PlanningPrisma, jwt: JwtPayload, key: string, auth: string, partial = false, measure = false) {
  const period = canonicalPeriod(key);
  const tenantId = jwt.tenantId;
  const scope = ledgerScope(jwt);
  const freeze = await prisma.forecastFreeze.findFirst({ where: { tenantId, period } });
  let ledger: Ledger;
  if (freeze) {
    ledger = freeze.ledger as unknown as Ledger;
    // Frozen amounts were stored by a workspace-wide principal. Re-evaluate
    // current source permissions even for unqualified deals:read holders.
    const scopedOwners = isWorkspaceAdmin(jwt) ? undefined : (await readCrm(jwt, period, auth)).scopedOwners;
    if (scope === 'team' || scopedOwners) {
      // A former manager cannot retain access after a transfer. A new manager
      // cannot inherit another manager's historical book either.
      const current = scope === 'team' ? scopedChart(await fetchOrgChart(tenantId, auth), jwt).owners : null;
      const permitted = scopedOwners ? new Set(scopedOwners) : null;
      const historical = scope === 'team' ? findNode(ledger.chart, jwt.sub) : undefined;
      const allowed = new Set<string>();
      function prune(node: OrgNode): OrgNode[] {
        const directReports = node.directReports?.flatMap(prune);
        if ((current && !current.has(node.userId)) || (permitted && !permitted.has(node.userId))) return directReports ?? [];
        allowed.add(node.userId);
        return [{ ...node, directReports }];
      }
      const chart = scope === 'all' ? ledger.chart.flatMap(prune) : historical ? prune(historical) : [];
      ledger = { ...ledger, chart, freezeExceptions: [], reps: ledger.reps.filter(row => allowed.has(row.repId)), unassigned: [] };
    }
  } else {
    const [roots, crm] = await Promise.all([fetchOrgChart(tenantId, auth), readCrm(jwt, period, auth).catch(error => {
      if (!partial || error.statusCode !== 503) throw error;
      return null;
    })]);
    ledger = await liveLedger(prisma, jwt, period, roots, crm);
  }
  let accuracy: ReturnType<typeof evaluateCommitments> = null;
  let accuracyUnavailable: string | null = null;
  if (measure && !writablePeriod(period) && (!freeze || !writablePeriod(period, freeze.createdAt))) {
    accuracyUnavailable = 'No forecast was captured before the period closed.';
  }
  if (measure && freeze && !writablePeriod(period) && writablePeriod(period, freeze.createdAt)) {
    const source = await readCrm(jwt, period, auth, freeze.createdAt.toISOString()).catch(error => {
      if (error.statusCode !== 503) throw error;
      return null;
    });
    if (source?.scopedOwners) {
      const stillVisible = new Set(source.scopedOwners);
      if (ledger.reps.some(rep => !stillVisible.has(rep.repId))) {
        throw new LedgerError(403, 'Forecast access changed. Refresh to see the current reporting scope.');
      }
    }
    if (source) accuracy = evaluateCommitments(ledger, freeze.createdAt, source);
    if (!accuracy) {
      accuracyUnavailable = !source ? 'Current booking data could not be loaded. Retry the comparison.' :
        !source.fxAsOf || !source.baseCurrency || ledger.baseCurrency !== source.baseCurrency
          ? 'Current exchange rates and the frozen base currency must match before comparing bookings.' :
        source.wonSince !== freeze.createdAt.toISOString() ? 'The booking source did not confirm the forecast cutoff.' :
        !ledger.reps.some(row => row.submitted) ? 'No submitted commitments are visible in your reporting scope.' :
        source.data.some(row => row.excludedFx?.won && ledger.reps.some(rep => rep.repId === row.ownerId))
          ? 'Some booked wins lack exchange rates. Review the currency settings.' :
        'The booking source could not verify fresh, comparable closing data. Refresh before comparing.';
    }
  }
  const sum = (key: 'repCommit' | 'finalForecast') => ledger.reps.some(row => row[key] == null) ? null :
    ledger.reps.reduce((total, row) => total.plus(row[key]!), new Decimal(0)).toNumber();
  return { ...ledger, accuracy, accuracyUnavailable, coverageCheck: checkCoverage(ledger), frozenAt: freeze?.createdAt ?? null,
    totals: { repTotal: sum('repCommit'), managerTotal: sum('finalForecast') } };
}

export async function freezeLedger(prisma: PlanningPrisma, jwt: JwtPayload, period: string, auth: string, exceptions: unknown = []) {
  if (ledgerScope(jwt) !== 'all' || period !== canonicalPeriod(period)) throw new LedgerError(403, 'A tenant-wide dated forecast is required');
  const { tenantId } = jwt;
  const [roots, crm] = await Promise.all([fetchOrgChart(tenantId, auth), readCrm(jwt, period, auth)]);
  if (crm.scopedOwners) throw new LedgerError(403, 'Cannot freeze a restricted forecast as a workspace total');
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${period}))`;
    const ledger = await liveLedger(tx, jwt, period, roots, crm);
    if (ledger.degradedReasons.length || !ledger.asOf || !ledger.fxAsOf) {
      throw new LedgerError(409, 'Cannot freeze incomplete forecast data');
    }
    const { missing, expected } = checkCoverage(ledger);
    if (!expected || !Array.isArray(exceptions) || exceptions.length !== missing.length) {
      throw new LedgerError(409, 'Review the expected sellers and document every missing submission or quota before freezing.');
    }
    const reasons = new Map(exceptions.map(item => [item?.key, item?.reason]));
    ledger.freezeExceptions = missing.map(({ key, repId }) => {
      const reason = reasons.get(key);
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
        throw new LedgerError(409, 'Coverage changed or a reason is missing. Refresh the forecast and review the exceptions.');
      }
      return { key, repId, reason: reason.trim(), actorId: jwt.sub };
    });
    return tx.forecastFreeze.create({ data: { tenantId, period, actorId: jwt.sub,
      ledger: JSON.parse(JSON.stringify(ledger)) }, select: { id: true, period: true, createdAt: true } });
  });
}


// Personal progress is deliberately NOT the team ledger with a client-side filter.
// Read only the authenticated owner's targets and never return other owners,
// private overrides, manager notes, exceptions, chart or currency evidence.
export async function personalProgress(prisma: PlanningPrisma, jwt: JwtPayload, key: string, auth: string) {
  if (!jwt.sub || !resolveRecordScope(jwt.permissions ?? [], 'deals:read')) throw new LedgerError(403, 'Deal access required');
  const period = canonicalPeriod(key);
  const crm = await readCrm(jwt, period, auth);
  if (crm.scopedOwners && !crm.scopedOwners.includes(jwt.sub)) throw new LedgerError(403,'Personal forecast unavailable');
  const ledger = await liveLedger(prisma, jwt, period, [], crm, true);
  const row = ledger.reps.find(r=>r.repId===jwt.sub);
  const valid = Number.isFinite(Date.parse(crm.asOf)) && Math.abs(Date.now()-Date.parse(crm.asOf))<=300000;
  if (!valid) throw new LedgerError(503,'Current deal figures unavailable');
  return { period, asOf:ledger.asOf, baseCurrency:ledger.baseCurrency, quota:row?.quota??null,
    quotaCurrency:row?.quotaCurrency??null, actual:row?.actual??null, attainment:row?.attainment??null,
    openPipeline:row?.openPipeline??null, weighted:row?.weighted??null, reason:row?.reason??null,
    excludedFx:row?.excludedFx??{open:0,won:0}, fxAsOf:ledger.fxAsOf, targetUpdatedAt:row?.quotaUpdatedAt??null };
}
