import { recordActivityEvent } from '../lib/activity-events.js';
import { validateCustomFields } from '../lib/custom-field-validation.js';
import { previewLeadRoute } from '../lib/lead-routing.js';
import { grant, suppressedLeads, emailKey } from '../lib/outreach-identity.js';
import { accountCode, reserveAccountCode } from '../lib/account-code.js';
import { recordRevision, revisionFailure } from '../lib/record-revision.js';
import { requireStageEvidence } from '../lib/stage-evidence.js';
import { deriveForecastCategory, effectiveProbability } from '../lib/forecast-rollup.service.js';
import { computeBlindIndex } from '@nexus/security';
import { canonicalFields, indexPhonePatch } from '../lib/phone.js';
import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, PERMISSIONS, BusinessRuleError, ConflictError, NotFoundError } from '@nexus/service-utils';
import type {
  ConvertLeadInput,
  CreateLeadInput,
  LeadListQuery,
  UpdateLeadInput,
} from '@nexus/validation';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import { recordFieldChanges, recordCreateSnapshot } from '../lib/field-history.js';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type {
  Account,
  Contact,
  Deal,
  Lead,
} from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';
import { firstTouchDueAt, firstTouchMinutes, syncCapacity } from '../lib/lead-capacity.js';
import { filterReadableRecords } from '../lib/sharing.js';
import { assignLeadToTerritory } from '../lib/territory-router.js';
import { assignTerritory, isTerritoryRoutingEnabled } from '../lib/territory-client.js';
import { autoEnrollCadence, isCadenceEnrollEnabled } from '../lib/cadence-client.js';
import {
  updateLeadDataQuality,
  updateAccountDataQuality,
  updateContactDataQuality,
  updateDealDataQuality,
} from '../lib/data-quality.js';
import {
  enforceValidationRules,
  applyFieldPermissions,
  maskFieldPermissions,
  mergeForValidation,
} from '../lib/write-guards.js';
import type { ReadAccessContext } from './deals.service.js';

type LeadListFilters = Omit<
  LeadListQuery,
  'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'
> & { sla?: boolean; queue?: 'unassigned' | 'overdue' };

interface ListPagination {
  page: number;
  limit: number;
  sortBy?: string;
  sortDir: 'asc' | 'desc';
}

export interface LeadConversionResult {
  lead: Lead;
  account: Account;
  contact: Contact;
  deal: Deal | null;
}

// Use the transaction's durable receipt to recover links after an interrupted
// response. Store only identifiers, never a second copy of personal data.
const conversionKey = (leadId: string) => 'lead-conversion/' + leadId;
type ConversionLinks = { accountId: string; contactId: string; dealId: string | null };

function buildWhere(
  tenantId: string,
  filters: LeadListFilters
): Prisma.LeadWhereInput {
  const where: Prisma.LeadWhereInput = { tenantId, deletedAt: null };
  if (filters.queue) {
    where.AND = [{ convertedAt: null, status: { notIn: ['CONVERTED', 'UNQUALIFIED'] } }];
    if (filters.queue === 'unassigned') where.needsAssignment = true;
    if (filters.queue === 'overdue') {
      where.firstTouchDueAt = { lt: new Date() };
      where.activities = { none: firstTouch(tenantId) };
    }
  }
  if (filters.ownerId) where.ownerId = filters.ownerId;
  if (filters.status) where.status = filters.status;
  if (filters.source) where.source = filters.source;
  if (filters.rating) where.rating = filters.rating;
  // Free-text `search` is intentionally NOT a SQL contains: firstName/
  // lastName/email are stored encrypted, so ciphertext substring match never
  // hits (it silently returned nothing whenever encryption was on). The
  // filter is applied decrypt-side in listLeads. `company` stays plaintext
  // but rides the same in-memory path for one consistent behavior.
  return where;
}

function firstTouch(tenantId: string): Prisma.ActivityWhereInput {
  return {
    tenantId, deletedAt: null, status: 'COMPLETED',
    type: { in: ['CALL', 'EMAIL', 'MEETING', 'DEMO', 'FOLLOW_UP', 'PROPOSAL', 'NEGOTIATION'] },
  };
}

async function leadHandoff(tx: Pick<CrmPrisma, 'activity' | 'outboxMessage'>, row: Lead) {
  const { tenantId } = row;
  const task = await tx.activity.create({ data: {
    tenantId, ownerId: row.ownerId, type: 'TASK', leadId: row.id,
    subject: 'Review assigned lead and contact preferences',
    dueDate: new Date(Date.now() + 86400000), customFields: { handoff: true },
  } });
  await recordActivityEvent(tx, task, 'activity.created');
  await tx.outboxMessage.create({ data: {
    tenantId, topic: TOPICS.NOTIFICATIONS, eventType: 'notification.requested', aggregateId: task.id, key: row.id,
    headers: { tenantId, source: 'crm-service', eventType: 'notification.requested' },
    payload: { channel: 'in_app', recipientId: row.ownerId, notificationType: 'lead.assigned',
      title: 'Lead assigned to you', body: 'Review contact preferences before following up.',
      entityType: 'lead', entityId: row.id, actionUrl: '/leads/' + row.id, metadata: { taskId: task.id } },
  } });
}

function leadMatchesQuery(row: Lead, needle: string): boolean {
  return [row.firstName, row.lastName, row.company, row.email, row.phone, row.jobTitle,
    row.source, row.id, (row as Lead & { code?: string }).code]
    .filter(Boolean).join(' ').toLowerCase().includes(needle);
}

function resolveSortField(
  sortBy: string | undefined
): keyof Prisma.LeadOrderByWithRelationInput {
  const allowed = new Set(['createdAt', 'updatedAt', 'score', 'lastName']);
  return (
    (sortBy && allowed.has(sortBy) ? sortBy : 'createdAt') as keyof Prisma.LeadOrderByWithRelationInput
  );
}

/**
 * Very simple rule-based scorer (Section 32). Richer deterministic scoring
 * lives inside CRM and does not depend on an external intelligence service.
 */
function scoreLead(data: Partial<Lead>): number {
  let score = 0;
  if (data.email) score += 15;
  if (data.phone) score += 10;
  if (data.jobTitle) score += 10;
  if (data.company) score += 10;
  if (data.industry) score += 5;
  if (data.website) score += 5;
  if (data.employeeCount && data.employeeCount > 100) score += 15;
  if (data.annualRevenue) {
    const rev = Number(data.annualRevenue);
    if (rev > 10_000_000) score += 20;
    else if (rev > 1_000_000) score += 10;
  }
  return Math.min(100, score);
}

export function createLeadsService(prisma: CrmPrisma, producer: NexusProducer) {
  async function enforceSuppression(tenantId: string, rows: Lead[]) {
    const blocked = await suppressedLeads(prisma, tenantId, rows.map(row => emailKey(row.email)));
    for (const row of rows) if (blocked.has(emailKey(row.email))) {
      row.doNotContact = true;
      row.gdprConsent = false;
      row.gdprConsentAt = null;
    }
  }

  async function loadOrThrow(tenantId: string, id: string): Promise<Lead> {
    const row = await prisma.lead.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('Lead', id);
    return row;
  }

  return {
    async listLeads(
      tenantId: string,
      filters: LeadListFilters,
      pagination: ListPagination,
      access: ReadAccessContext,
      jwt: JwtPayload,
      subordinates: ReadonlySet<string>
    ) {
      const where: Prisma.LeadWhereInput = {
        tenantId, deletedAt: null, AND: [buildWhere(tenantId, filters), access.ownershipWhere ?? {}],
      };
      const sort = resolveSortField(pagination.sortBy);
      const orderBy: Prisma.LeadOrderByWithRelationInput[] = [
        { [sort]: pagination.sortDir }, { id: pagination.sortDir },
      ];
      const needle = filters.search?.trim().toLowerCase();
      const offset = (pagination.page - 1) * pagination.limit;
      const counts: Record<string, number> = {};
      let total = 0, score = 0, scored = 0;
      let page: Lead[] = [];
      const admin = jwt.roles?.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN');
      const asOf = new Date();
      const canReadOutcomes = checkPermission(jwt.permissions ?? [], PERMISSIONS.ACTIVITIES.READ);
      const sla = { onTime: 0, late: 0, overdue: 0, pending: 0, unknown: 0, noDeadline: 0, closedUntouched: 0,
        contacted: 0, responded: canReadOutcomes ? 0 : null };
      async function outreach(rows: Lead[], summarize: boolean) {
        const ids = rows.map(row => row.id);
        const where = { ...firstTouch(tenantId), leadId: { in: ids } };
        const touched = new Map<string, Date | null>();
        const responses = new Map<string, Date | null>();
        if (ids.length) {
          const groups = await prisma.activity.groupBy({
            by: ['leadId'], where, _min: { completedAt: true }, _count: { _all: true, completedAt: true },
          });
          for (const group of groups) {
            // A missing timestamp prevents a reliable earliest date.
            if (group.leadId) touched.set(group.leadId,
              group._count.completedAt === group._count._all ? group._min.completedAt : null);
          }
          if (canReadOutcomes && touched.size) {
            const replies = await prisma.activity.groupBy({
              by: ['leadId'], where: { ...where, OR: [
                { type: 'CALL', outcome: 'CONNECTED' },
                { outcome: { in: ['REPLIED', 'CUSTOMER_RESPONDED'] } },
              ] }, _min: { completedAt: true },
            });
            for (const reply of replies) if (reply.leadId) responses.set(reply.leadId, reply._min.completedAt);
          }
        }
        if (summarize) for (const lead of rows) {
          const at = touched.get(lead.id);
          if (at !== undefined) sla.contacted++;
          if (sla.responded !== null && responses.has(lead.id)) sla.responded++;
          if (!lead.firstTouchDueAt) sla.noDeadline++;
          else if (at === null) sla.unknown++;
          else if (at) sla[at <= lead.firstTouchDueAt ? 'onTime' : 'late']++;
          else if (lead.convertedAt || ['CONVERTED', 'UNQUALIFIED'].includes(lead.status)) sla.closedUntouched++;
          else sla[lead.firstTouchDueAt < asOf ? 'overdue' : 'pending']++;
        }
        return { touched, responses };
      }
      if (!filters.sla && !needle && sort !== 'lastName' && admin) {
        const [summary, rows] = await Promise.all([
          prisma.lead.groupBy({ by: ['status'], where, _count: true, _sum: { score: true } }),
          prisma.lead.findMany({ where, orderBy, skip: offset, take: pagination.limit }),
        ]);
        page = rows;
        for (const group of summary) {
          counts[group.status] = group._count;
          total += group._count;
          score += group._sum.score ?? 0;
        }
        scored = total;
      } else {
        // Search decrypted, permitted fields only. Apply sharing BEFORE counting
        // and slicing. Don't cache across users or reuse an old rights snapshot.
        // Only an encrypted name sort requires retaining all matches.
        let cursor: string | undefined;
        for (;;) {
          const rows: Lead[] = await prisma.lead.findMany({
            where, orderBy, take: 500, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          });
          const visible = await filterReadableRecords(prisma, tenantId, jwt, 'lead', rows, subordinates);
          const masked = await maskFieldPermissions(prisma, tenantId, 'lead', visible, access.roles) as Lead[];
          const matches: Lead[] = [];
          for (const lead of masked) {
            if (needle && !leadMatchesQuery(lead, needle)) continue;
            if (filters.sla) matches.push(lead);
            if (sort === 'lastName' || (total >= offset && page.length < pagination.limit)) page.push(lead);
            total++;
            if (lead.status) counts[lead.status] = (counts[lead.status] ?? 0) + 1;
            if (typeof lead.score === 'number') { score += lead.score; scored++; }
          }
          if (filters.sla) await outreach(matches, true);
          if (rows.length < 500) break;
          cursor = rows[rows.length - 1].id;
        }
        if (sort === 'lastName') {
          const dir = pagination.sortDir === 'desc' ? -1 : 1;
          page = page.sort((a,b) => (a.lastName ?? '').localeCompare(b.lastName ?? '') * dir)
            .slice(offset, offset + pagination.limit);
        }
      }
      await enforceSuppression(tenantId, page);
      const { touched, responses } = await outreach(page, false);
      return {
        ...toPaginatedResult(page.map(row => {
          const firstTouchAt = touched.get(row.id) ?? null;
          return {
            ...row, firstTouchComplete: touched.has(row.id), firstTouchAt,
            responseRecorded: canReadOutcomes ? responses.has(row.id) : null,
            firstResponseAt: responses.get(row.id) ?? null,
            firstTouchLate: firstTouchAt && row.firstTouchDueAt ? firstTouchAt > row.firstTouchDueAt : null,
          };
        }),
          total, pagination.page, pagination.limit),
        summary: { counts, sla: filters.sla ? sla : undefined, deadlineConfigured: firstTouchMinutes() !== null, averageScore: scored ? Math.round(score / scored) : null },
      };
    },

    async getLeadById(tenantId: string, id: string, access?: ReadAccessContext): Promise<Lead> {
      const row = await loadOrThrow(tenantId, id);
      await enforceSuppression(tenantId, [row]);
      const receipt = row.convertedAt ? await prisma.idempotencyKey.findFirst({
        where: { tenantId, key: conversionKey(id) }, select: { response: true },
      }) : null;
      const links = receipt?.response as ConversionLinks | undefined;
      if (links) Object.assign(row, {
        convertedToAccountId: links.accountId, convertedToContactId: links.contactId,
        convertedToDealId: links.dealId,
      });
      return (await maskFieldPermissions(
        prisma,
        tenantId,
        'lead',
        row as unknown as Record<string, unknown>,
        access?.roles
      )) as unknown as Lead;
    },

    async findDuplicateLeads(
      tenantId: string,
      data: { excludeId?: string; email?: string | null; phone?: string | null; country?: string | null; firstName?: string; lastName?: string; company?: string | null }
    ): Promise<Array<{ id: string; firstName: string; lastName: string; email: string | null; matchReason: string }>> {
      const duplicates: Array<{ id: string; firstName: string; lastName: string; email: string | null; matchReason: string }> = [];
      if (data.email) {
        // Randomized ciphertext must be compared after tenant-scoped decryption.
        let after: string | undefined;
        const key = emailKey(data.email);
        while (key) {
          const rows: Pick<Lead, 'email' | 'id' | 'firstName' | 'lastName'>[] = await prisma.lead.findMany({
            where: { tenantId, email: { not: null }, deletedAt: null,
              id: { ...(data.excludeId ? { not: data.excludeId } : {}), ...(after ? { gt: after } : {}) } },
            orderBy: { id: 'asc' }, take: 500,
            select: { id: true, email: true, firstName: true, lastName: true },
          });
          const byEmail = rows.find(row => emailKey(row.email) === key);
          if (byEmail) {
            duplicates.push({ id: byEmail.id, firstName: byEmail.firstName, lastName: byEmail.lastName, email: byEmail.email, matchReason: 'email' });
            break;
          }
          if (rows.length < 500) break;
          after = rows[rows.length - 1]!.id;
        }
      }
      const hash = canonicalFields(tenantId, data, false).phoneHash;
      if (hash) {
        const byPhone = await prisma.lead.findFirst({
          where: { tenantId, phoneHash: hash, deletedAt: null, convertedAt: null, ...(data.excludeId ? { id: { not: data.excludeId } } : {}) },
        });
        if (byPhone && !duplicates.some(d => d.id === byPhone.id)) {
          duplicates.push({ id: byPhone.id, firstName: byPhone.firstName, lastName: byPhone.lastName, email: byPhone.email, matchReason: 'phone' });
        }
      }
      if (data.firstName && data.lastName && data.company) {
        const byName = await prisma.lead.findFirst({
          where: {
            tenantId,
            firstName: { equals: data.firstName, mode: 'insensitive' },
            lastName: { equals: data.lastName, mode: 'insensitive' },
            company: { equals: data.company, mode: 'insensitive' },
            ...(data.excludeId ? { id: { not: data.excludeId } } : {}),
            deletedAt: null,
          },
        });
        if (byName && !duplicates.some((d) => d.id === byName.id)) {
          duplicates.push({ id: byName.id, firstName: byName.firstName, lastName: byName.lastName, email: byName.email, matchReason: 'name+company' });
        }
      }
      return duplicates;
    },

    async createLead(tenantId: string, data: CreateLeadInput & { assignmentMode?: 'auto' | 'manual'; assignedBy?: string; directory?: ReadonlySet<string>; verifyTerritoryOwner?: (id: string) => Promise<boolean> }, force = false, creatorId?: string, creatorName?: string): Promise<Lead> {
      await validateCustomFields(prisma,tenantId,'lead',data.customFields);
      if (!force) {
        const duplicates = await this.findDuplicateLeads(tenantId, {
          email: data.email ?? null,
          phone: data.phone, country: data.country,
          firstName: data.firstName,
          lastName: data.lastName,
          company: data.company ?? null,
        });
        if (duplicates.length > 0) {
          const e = new ConflictError('Lead', 'duplicate');
          (e as any).duplicates = duplicates;
          throw e;
        }
      }
      // Enforce active validation rules (fail-open: no rules / eval error => allow).
      await enforceValidationRules(prisma, tenantId, 'lead', {
        ...data, status: 'NEW', source: data.source ?? 'MANUAL',
      });

      const score = scoreLead(data as Partial<Lead>);
      const blocked = data.doNotContact || (await suppressedLeads(prisma, tenantId, [emailKey(data.email)])).has(emailKey(data.email));
      const imported = data.source === 'IMPORT';
      const manual = imported || data.assignmentMode === 'manual' ||
        (data.assignmentMode !== 'auto' && !!data.assignedBy && data.assignedBy !== data.ownerId);
      const createdAt = new Date();
      const initial: Prisma.LeadUncheckedCreateInput = {
          createdAt, firstTouchDueAt: firstTouchDueAt(createdAt, tenantId),
          needsAssignment: !manual,
          assignmentReason: imported ? 'Imported owner' : manual ? 'Assigned explicitly' : 'No eligible route yet. Check location and team capacity.',
          tenantId,
          ownerId: data.ownerId,
          firstName: data.firstName,
          lastName: data.lastName,
          email: data.email ?? null,
          phone: data.phone ?? null,
          ...canonicalFields(tenantId, data, false),
          company: data.company ?? null,
          jobTitle: data.jobTitle ?? null,
          source: data.source,
          rating: data.rating,
          industry: data.industry ?? null,
          website: data.website ?? null,
          annualRevenue:
            data.annualRevenue != null ? new Prisma.Decimal(data.annualRevenue) : null,
          employeeCount: data.employeeCount ?? null,
          country: data.country ?? null,
          city: data.city ?? null,
          address: data.address ?? null,
          linkedInUrl: data.linkedInUrl ?? null,
          twitterHandle: data.twitterHandle ?? null,
          utmSource: data.utmSource ?? null,
          utmMedium: data.utmMedium ?? null,
          utmCampaign: data.utmCampaign ?? null,
          utmContent: data.utmContent ?? null,
          utmTerm: data.utmTerm ?? null,
          doNotContact: blocked,
          gdprConsent: !blocked && !!data.gdprConsent,
          gdprConsentAt: !blocked && data.gdprConsent ? new Date() : null,
          customFields: data.customFields as Prisma.InputJsonValue,
          tags: data.tags,
          score,
      };
      const created = manual || data.directory ? await prisma.$transaction(async tx => {
        // Acquire in a stable order. The cursor and lead must commit together.
        if (!manual) await tx.$queryRaw`SELECT id FROM "AssignmentRule" WHERE "tenantId" = ${tenantId}
          AND module = 'lead' AND "isActive" = true ORDER BY id FOR UPDATE`;
        const route = manual ? null : await previewLeadRoute(tx as unknown as CrmPrisma, tenantId, data, data.directory!);
        if (!manual && !route) return tx.lead.create({ data: initial });
        const ownerId = route?.userId ?? data.ownerId;
        const rep = await tx.salesRep.findFirst({ where: { tenantId, userId: ownerId, deletedAt: null } });
        if (rep && !manual) {
          await syncCapacity(tx, tenantId, rep.id);
          // Never let an automatic rule bypass the last-slot reservation.
          const available = await tx.salesRep.findFirst({
            where: { tenantId, id: rep.id, isActive: true, activeLeads: { lt: rep.capacity }, capacity: rep.capacity },
          });
          if (!available) return tx.lead.create({ data: initial });
        }
        const row = await tx.lead.create({
          data: {
            ...initial, ownerId, needsAssignment: false, assignmentReason: manual ? initial.assignmentReason : 'Assignment rule',
            assignedTo: rep?.isActive ? rep.id : null, territoryId: rep?.isActive ? rep.territoryId : null,
          },
        });
        if (route && route.strategy !== 'LOAD_BALANCED') {
          await tx.assignmentRule.update({ where: { id: route.ruleId, tenantId }, data: { cursor: { increment: 1 } } });
        }
        if (!imported && data.assignedBy && data.assignedBy !== row.ownerId) await leadHandoff(tx, row);
        await syncCapacity(tx, tenantId, row.assignedTo);
        return row;
      }) : await prisma.lead.create({ data: initial });

      await producer
        .publish(TOPICS.LEADS, {
          type: 'lead.created',
          tenantId,
          payload: {
            id: created.id,
            leadId: created.id,
            ...{routingManagedByCrm: manual || Boolean(data.directory) || isTerritoryRoutingEnabled()},
            firstName: created.firstName,
            lastName: created.lastName,
            company: created.company ?? undefined,
            email: created.email ?? undefined,
            status: created.status,
            ownerId: created.ownerId,
            source: created.source,
            rating: created.rating,
            country: created.country ?? undefined,
          },
        })
        .catch(() => undefined);

      // Territory assignment (synchronous for immediate UX)
      // A guided import preserves its assigned owner and cannot enroll recipients.
      const ruleApplied = !manual && !!data.directory && !created.needsAssignment;
      const assignment = manual || ruleApplied ? null : await assignLeadToTerritory(prisma, tenantId, created);
      if (assignment) {
        Object.assign(created, {
          ownerId: assignment.userId, territoryId: assignment.territoryId,
          assignedTo: assignment.salesRepId, updatedAt: assignment.updatedAt,
          needsAssignment: false, assignmentReason: assignment.reason,
        });
        // Notify downstream (realtime + notification) that the lead now has an
        // owner. Fire-and-forget/guarded so a publish failure never breaks create.
        await producer
          .publish(TOPICS.LEADS, {
            type: 'lead.assigned',
            tenantId,
            payload: {
              leadId: created.id,
              tenantId,
              ownerId: assignment.userId,
              territoryId: assignment.territoryId,
            },
          })
          .catch(() => undefined);
      }

      // ─── External territory-service routing + cadence auto-enroll ───────────
      // Additive, enrichment-only, and STRICTLY FAIL-OPEN. Both calls run AFTER
      // the row is committed (no open transaction) and the clients swallow every
      // error (returning null + warn), so a territory/cadence outage, timeout, or
      // non-2xx can NEVER fail or roll back the lead create. When the env URLs
      // are unset the clients are disabled and these calls are skipped entirely.
      //
      // The in-CRM native router (assignLeadToTerritory, above) remains
      // authoritative for owner assignment when a CRM-native Territory matches.
      // We only consult the standalone territory-service as a fallback when the
      // native router did not assign, and only override the owner when the caller
      // did not explicitly choose one (territoryId enrichment always applies).
      if (!manual && !ruleApplied && !assignment && isTerritoryRoutingEnabled()) {
        const routing = await assignTerritory(tenantId, 'lead', {
          country: created.country ?? undefined,
          city: created.city ?? undefined,
          region: (created.customFields as Record<string,unknown> | null)?.routingRegion,
          postalCode: (created.customFields as Record<string,unknown> | null)?.routingPostalCode,
          industry: created.industry ?? undefined,
          source: created.source ?? undefined,
          companySize: created.employeeCount ?? undefined,
          employeeCount: created.employeeCount ?? undefined,
          annualRevenue:
            created.annualRevenue != null ? Number(created.annualRevenue) : undefined,
        });
        if (routing?.territoryId) {
          const ownerExplicitlySet = data.assignmentMode !== 'auto' && Boolean(data.ownerId);
          const prevOwnerId = created.ownerId;
          const nextOwnerId =
            !ownerExplicitlySet && routing.ownerId ? routing.ownerId : prevOwnerId;
          try {
            const externalId = routing.territoryId;
            const accepted = !!routing.ownerId && !ownerExplicitlySet;
            if (accepted && data.verifyTerritoryOwner && !await data.verifyTerritoryOwner(nextOwnerId)) {
              throw new Error('The matched territory owner could not be verified');
            }
            const result = await prisma.$transaction(async tx => {
              const rep = accepted ? await tx.salesRep.findFirst({
                where: { tenantId, userId: nextOwnerId, deletedAt: null, isActive: true },
              }) : null;
              if (accepted && !data.verifyTerritoryOwner && !await tx.user.findFirst({ where: { id: nextOwnerId, tenantId, isActive: true } })) return created;
              if (rep) {
                await syncCapacity(tx, tenantId, rep.id);
                const current = await tx.salesRep.findFirstOrThrow({ where: { id: rep.id, tenantId } });
                if (current.activeLeads >= current.capacity || !current.isActive) return created;
              }
              // Lead.territoryId is a local FK. Keep a manual projection so the
              // native router never evaluates external rules a second time.
              const marker = 'Managed by territory-service';
              const name = routing.territoryName?.trim() || 'External territory';
              await tx.territory.createMany({
                data: [{ id: externalId, tenantId, name, assignmentMode: 'manual', description: marker }],
                skipDuplicates: true,
              });
              const mirror = await tx.territory.findFirstOrThrow({where:{id:externalId,tenantId}});
              if (mirror.description !== marker || mirror.assignmentMode !== 'manual' || mirror.deletedAt) {
                throw new Error('External territory conflicts with a local territory');
              }
              if (mirror.name !== name && routing.territoryName) {
                await tx.territory.update({where:{ id:externalId,tenantId,description:marker },data:{name}});
              }
              const row = await tx.lead.update({
                where: { id: created.id, tenantId, updatedAt: created.updatedAt },
                data: {
                  territoryId: routing.territoryId, ownerId: nextOwnerId, assignedTo: rep?.id,
                  ...(accepted ? { needsAssignment: false, assignmentReason: 'External territory rule' } : {}),
                },
              });
              await syncCapacity(tx, tenantId, row.assignedTo);
              return row;
            });
            Object.assign(created, result);
            if (created.ownerId !== prevOwnerId) {
              await producer
                .publish(TOPICS.LEADS, {
                  type: 'lead.assigned',
                  tenantId,
                  payload: {
                    leadId: created.id,
                    tenantId,
                    ownerId: nextOwnerId,
                    territoryId: routing.territoryId,
                  },
                })
                .catch(() => undefined);
            }
          } catch (err) {
            // The committed lead remains in the unassigned queue for follow-up.
            console.warn(
              '[territory-client] lead territory persist failed; continuing',
              err
            );
          }
        }
      }

      // Cadence auto-enroll on lead.created — independent of territory routing.
      if (!imported && isCadenceEnrollEnabled()) {
        await autoEnrollCadence(tenantId, 'lead.created', {
          objectType: 'LEAD',
          objectId: created.id,
          ownerId: created.ownerId,
        });
      }

      // Data quality scoring (fire-and-forget)
      updateLeadDataQuality(prisma, created.id).catch(() => undefined);

      // Full field-history: initial snapshot on CREATE (oldValue=null per tracked
      // field). Fail-open inside the helper so history never breaks the create.
      await recordCreateSnapshot(
        prisma,
        tenantId,
        'lead',
        created.id,
        created as unknown as Record<string, unknown>,
        creatorId ?? created.ownerId,
        creatorName ?? 'system'
      );

      return created;
    },

    async updateLead(
      tenantId: string,
      id: string,
      data: UpdateLeadInput,
      changedBy?: string,
      changedByName?: string,
      roles?: string[],
      ifMatch?: string
    ): Promise<Lead> {
      const existing = await loadOrThrow(tenantId, id);
      const revision = recordRevision(existing.updatedAt, ifMatch);
      const oldValues: Record<string, unknown> = {};
      const update: Prisma.LeadUpdateInput = {};
      const scalarFields: (keyof UpdateLeadInput)[] = [
        'firstName',
        'lastName',
        'email',
        'phone',
        'company',
        'jobTitle',
        'source',
        'rating',
        'status',
        'score',
        'industry',
        'website',
        'employeeCount',
        'country',
        'city',
        'address',
        'linkedInUrl',
        'twitterHandle',
        'utmSource',
        'utmMedium',
        'utmCampaign',
        'utmContent',
        'utmTerm',
        'ownerId',
        'doNotContact',
      ];
      for (const f of scalarFields) {
        if (data[f] !== undefined) {
          (update as Record<string, unknown>)[f] = data[f];
          (oldValues as Record<string, unknown>)[f] = (existing as Record<string, unknown>)[f];
        }
      }
      if (data.annualRevenue !== undefined) {
        update.annualRevenue = new Prisma.Decimal(data.annualRevenue);
        oldValues.annualRevenue = existing.annualRevenue;
      }
      if (data.gdprConsent !== undefined) {
        update.gdprConsent = data.gdprConsent;
        if (data.gdprConsent) update.gdprConsentAt = new Date();
      }
      if (data.customFields !== undefined) {
        update.customFields = data.customFields as Prisma.InputJsonValue;
        oldValues.customFields = existing.customFields;
      }
      if (data.tags !== undefined) { update.tags = data.tags; oldValues.tags = existing.tags; }

      // FieldPermission: strip fields the caller may not write (fail-open when
      // no roles supplied / no permission rows / any error).
      const permResult = await applyFieldPermissions(
        prisma,
        tenantId,
        'lead',
        update as Record<string, unknown>,
        roles
      );
      const safeUpdate = permResult.update as Prisma.LeadUpdateInput;
      if(safeUpdate.email!==undefined && String(safeUpdate.email??'').trim().toLowerCase()!==(existing.email??'').trim().toLowerCase()){
        safeUpdate.gdprConsent=false;
        safeUpdate.gdprConsentAt=null;
      }
      if(safeUpdate.gdprConsent===false)safeUpdate.gdprConsentAt=null;
      // A newly required field is enforced on creation and field edits, not unrelated legacy record changes.
      if (safeUpdate.customFields !== undefined) await validateCustomFields(prisma,tenantId,'lead',safeUpdate.customFields);
      indexPhonePatch(tenantId, existing, safeUpdate as Record<string, unknown>, false);

      // Validation rules run against the post-write record (existing + patch).
      await enforceValidationRules(
        prisma,
        tenantId,
        'lead',
        mergeForValidation(existing as Record<string, unknown>, safeUpdate as Record<string, unknown>)
      );

      const { ownerId, status } = safeUpdate as Prisma.LeadUncheckedUpdateInput;
      if (status === 'CONVERTED' && !existing.convertedAt) {
        throw new BusinessRuleError('Use Convert to create the account and contact.');
      }
      if (status && status !== 'CONVERTED' && existing.convertedAt) {
        throw new BusinessRuleError('Cannot change the status of a converted lead');
      }
      const updated = await (ownerId || status ? prisma.$transaction(async tx => {
        const reassigned = typeof ownerId === 'string' && (ownerId !== existing.ownerId || existing.needsAssignment);
        const rep = reassigned ? await tx.salesRep.findFirst({
          where: { userId: ownerId, tenantId, deletedAt: null, isActive: true },
        }) : null;
        const row = await tx.lead.update({
          // Compare the previous assignment too, so concurrent transfers cannot
          // miss an intermediate rep or reopen a converted lead.
          where: { id, tenantId, deletedAt: null, ownerId: existing.ownerId, assignedTo: existing.assignedTo,
            convertedAt: existing.convertedAt, ...revision },
          data: {
            ...safeUpdate,
            ...(reassigned ? { assignedTo: rep?.id ?? null, territoryId: rep?.territoryId ?? null,
              needsAssignment: false, assignmentReason: 'Assigned explicitly' } : {}),
          } as Prisma.LeadUncheckedUpdateInput,
        });
        if (reassigned && !row.convertedAt) {
          await leadHandoff(tx, row);
        }
        await syncCapacity(tx, tenantId, existing.assignedTo, row.assignedTo);
        return row;
      }) : prisma.lead.update({
        where: { id, tenantId, ...revision }, data: safeUpdate,
      })).catch(error => revisionFailure(error, ifMatch));
      if (changedBy) {
        await recordFieldChanges(prisma, tenantId, 'lead', id, oldValues, data as Record<string, unknown>, changedBy, changedByName);
      }
      await producer
        .publish(TOPICS.LEADS, {
          type: 'lead.updated',
          tenantId,
          payload: {
            id: updated.id,
            leadId: updated.id,
            firstName: updated.firstName,
            lastName: updated.lastName,
            company: updated.company ?? undefined,
            email: updated.email ?? undefined,
            status: updated.status,
            ownerId: updated.ownerId,
            source: updated.source,
            score: updated.score,
            changedFields: Object.keys(update),
          },
        })
        .catch(() => undefined);
      // Recalculate data quality when key fields change
      updateLeadDataQuality(prisma, id).catch(() => undefined);
      return updated;
    },

    /**
     * Kanban status transition (Section 34.2 → `PATCH /leads/:id/status`).
     * Delegates the field write + `lead.updated` emission to `updateLead`, then
     * — when the target status is `QUALIFIED` or `UNQUALIFIED` — additionally
     * publishes a `lead.qualified` (QUALIFIED) or `lead.unqualified`
     * (UNQUALIFIED) event (realtime-service subscribes to both fan-outs).
     *
     * Guards against illegal transitions out of a `CONVERTED` lead. Publishing
     * the qualification event is fire-and-forget so it can never break the write.
     */
    async transitionLeadStatus(
      tenantId: string,
      id: string,
      status: Lead['status'],
      changedBy?: string,
      changedByName?: string,
      roles?: string[]
    ): Promise<Lead> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'CONVERTED' && status !== 'CONVERTED') {
        throw new BusinessRuleError('Cannot change the status of a converted lead');
      }
      const updated = await this.updateLead(
        tenantId,
        id,
        { status } as UpdateLeadInput,
        changedBy,
        changedByName,
        roles
      );
      if (status === 'QUALIFIED' || status === 'UNQUALIFIED') {
        await producer
          .publish(TOPICS.LEADS, {
            // Emit a distinct type per transition so a downstream consumer keying
            // on the event type never mistakes a disqualification for a
            // qualification. The `qualified` boolean in the payload is preserved.
            type: status === 'QUALIFIED' ? 'lead.qualified' : 'lead.unqualified',
            tenantId,
            payload: {
              leadId: updated.id,
              tenantId,
              ownerId: updated.ownerId,
              status: updated.status,
              qualified: status === 'QUALIFIED',
              qualifiedBy: changedBy,
            },
          })
          .catch(() => undefined);
      }
      return updated;
    },

    async deleteLead(
      tenantId: string,
      id: string,
      deletedBy?: string,
      deletedByName?: string
    ): Promise<void> {
      const existing = await loadOrThrow(tenantId, id);
      await prisma.$transaction(async tx => {
        const row = await tx.lead.update({
          where: { id, tenantId, deletedAt: null },
          data: { deletedAt: new Date(), deletedBy: deletedBy ?? null, deletedByName: deletedByName ?? null },
        });
        await syncCapacity(tx, tenantId, row.assignedTo);
      });
      await producer
        .publish(TOPICS.LEADS, {
          type: 'lead.archived',
          tenantId,
          payload: {
            leadId: existing.id,
            ownerId: existing.ownerId,
            status: existing.status,
          },
        })
        .catch(() => undefined);
    },

    async archivedLeads(where: Prisma.LeadWhereInput & { tenantId: string }, access: ReadAccessContext, page: number, limit: number) {
      const [rows, total] = await Promise.all([
        prisma.lead.findMany({
          where, orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * limit, take: limit,
          select: { id: true, firstName: true, lastName: true, deletedByName: true, deletedAt: true, archiveHeldAt: true },
        }),
        prisma.lead.count({ where }),
      ]);
      const data = await maskFieldPermissions(prisma, where.tenantId, 'lead', rows, access.roles);
      return { data, total };
    },

    async restoreLead(tenantId: string, id: string, ownerId?: string): Promise<Lead> {
      const restored = await prisma.$transaction(async tx => {
        const row = await tx.lead.update({
          where: { id, tenantId, deletedAt: { not: null }, archiveHeldAt: null, ...(ownerId !== undefined ? { ownerId } : {}) },
          data: { deletedAt: null, deletedBy: null, deletedByName: null },
        }).catch((err: unknown) => {
          if ((err as { code?: string })?.code === 'P2025') throw new NotFoundError('Lead', id);
          throw err;
        });
        await syncCapacity(tx, tenantId, row.assignedTo);
        return row;
      });
      await producer
        .publish(TOPICS.LEADS, {
          type: 'lead.restored',
          tenantId,
          payload: {
            leadId: restored.id,
            ownerId: restored.ownerId,
            status: restored.status,
          },
        })
        .catch(() => undefined);
      return restored;
    },

    /**
     * Converts a lead to Account + Contact + optionally a Deal (Section 34.2
     * → `POST /leads/:id/convert`). Executes all writes in a single
     * transaction and marks the lead as CONVERTED.
     */
    async convertLead(
      tenantId: string,
      id: string,
      input: ConvertLeadInput
    ): Promise<LeadConversionResult> {
      const lead = await loadOrThrow(tenantId, id);
      await enforceSuppression(tenantId, [lead]);
      const key = conversionKey(id);
      // Validate before opening the transaction. The creation outbox uses a
      // separate connection, so account/contact events could survive rollback.
      // Replays load the receipt even if the original pipeline has since closed.
      let dealStage: { probability: number; pipeline: { currency: string } } | null = null;
      if (lead.status !== 'CONVERTED') {
        if (lead.status === 'UNQUALIFIED') {
          throw new BusinessRuleError('Unqualified leads must be re-qualified before conversion.');
        }
        if (lead.doNotContact) {
          throw new BusinessRuleError('Cannot convert a Do Not Contact lead.');
        }
        if (lead.gdprConsent !== true) {
          throw new BusinessRuleError('Record consent before converting this lead.');
        }
        if (input.createDeal && (!input.pipelineId || !input.stageId)) {
          throw new BusinessRuleError('Select a pipeline and starting stage to create a deal.');
        }
        if (input.accountId && !await prisma.account.findFirst({ where: { tenantId, id: input.accountId } })) {
          throw new NotFoundError('Account', input.accountId);
        }
        if (input.createDeal) {
          const stage = await prisma.stage.findFirst({
            where: { id: input.stageId as string, tenantId },
            include: { pipeline: true },
          });
          if (!stage) throw new NotFoundError('Stage', input.stageId as string);
          if (stage.pipelineId !== input.pipelineId) {
            throw new BusinessRuleError('Stage does not belong to the given pipeline');
          }
          if (!stage.pipeline.isActive || stage.pipeline.tenantId !== tenantId || stage.isWon || stage.isLost) {
            throw new BusinessRuleError('Choose an open stage in an active pipeline.');
          }
          requireStageEvidence(stage.requiredFields, {
            customFields:input.dealFields,
            ownerId: lead.ownerId, name: input.dealName ?? lead.company ?? lead.lastName, amount: input.dealAmount ?? 0,
            pipelineId: input.pipelineId, stageId: input.stageId, currency: stage.pipeline.currency,
            expectedCloseDate: input.expectedCloseDate,
            // The transaction always creates or reuses both relationships.
            accountId: input.accountId ?? true, contactIds: [true],
          });
          dealStage = stage;
        }
      }

      const result = await prisma.$transaction(async (tx) => {
        // A conditional write serializes concurrent submissions. On rollback
        // the status change and every new record roll back together.
        const claim = await tx.lead.updateMany({
          where: {
            tenantId, id, deletedAt: null, doNotContact: false, gdprConsent: true,
            status: { notIn: ['CONVERTED', 'UNQUALIFIED'] },
          },
          data: { status: 'CONVERTED', convertedAt: new Date() },
        });
        if (!claim.count) {
          const receipt = await tx.idempotencyKey.findFirst({ where: { tenantId, key } });
          if (!receipt) throw new BusinessRuleError('Lead already converted or no longer eligible. Refresh before converting.');
          const links = receipt.response as ConversionLinks;
          const refreshed = await tx.lead.findFirstOrThrow({ where: { tenantId, id } });
          const account = await tx.account.findFirstOrThrow({ where: { tenantId, id: links.accountId } });
          const contact = await tx.contact.findFirstOrThrow({ where: { tenantId, id: links.contactId } });
          const deal = links.dealId ? await tx.deal.findFirstOrThrow({ where: { tenantId, id: links.dealId } }) : null;
          return { lead: refreshed, account, contact, deal, replay: true };
        }
        const emailHash = lead.email ? computeBlindIndex(lead.email) : null;
        const existingContact = emailHash ? await tx.contact.findFirst({ where: { tenantId, emailHash } }) : null;
        if (existingContact && existingContact.accountId !== input.accountId) {
          throw new BusinessRuleError('A contact with this email already exists. Select their existing company to reuse the contact.');
        }
        if(!input.accountId)await validateCustomFields(tx as unknown as CrmPrisma,tenantId,'account',input.accountFields);
        if(!existingContact)await validateCustomFields(tx as unknown as CrmPrisma,tenantId,'contact',input.contactFields);
        if(dealStage)await validateCustomFields(tx as unknown as CrmPrisma,tenantId,'deal',input.dealFields);
        const account =
          input.accountId !== undefined
            ? await tx.account.update({
                where: { id: input.accountId },
                data: { updatedAt: new Date() },
              })
            : await tx.account.create({
                data: {
                  tenantId,
                  ownerId: lead.ownerId,
                  code: await reserveAccountCode(tx, tenantId, await accountCode(tx, tenantId, lead)),
                  accountKind: (lead.customFields as Record<string, unknown> | null)?.customerKind === 'INDIVIDUAL'
                    ? 'INDIVIDUAL' : 'ORGANIZATION',
                  customFields:(input.accountFields??{}) as Prisma.InputJsonValue,
                  name: input.accountName ?? lead.company ?? `${lead.firstName} ${lead.lastName}`,
                  industry: lead.industry,
                  website: lead.website,
                  phone: lead.phone,
                  email: lead.email,
                  annualRevenue: lead.annualRevenue,
                  employeeCount: lead.employeeCount,
                  country: lead.country,
                  city: lead.city,
                  address: lead.address,
                  type: 'PROSPECT',
                  status: 'ACTIVE',
                },
              });

        const contact = existingContact ?? await tx.contact.create({
          data: {
            tenantId,
            ownerId: lead.ownerId,
            accountId: account.id,
            customFields:(input.contactFields??{}) as Prisma.InputJsonValue,
            firstName: lead.firstName,
            lastName: lead.lastName,
            email: lead.email,
            emailHash,
            phone: lead.phone,
            ...canonicalFields(tenantId, lead, true),
            jobTitle: lead.jobTitle,
            linkedInUrl: lead.linkedInUrl,
            country: lead.country,
            city: lead.city,
            address: lead.address,
            gdprConsent: !lead.doNotContact && lead.gdprConsent,
            doNotCall:lead.doNotContact,doNotEmail:lead.doNotContact,
            gdprConsentAt: lead.gdprConsentAt,
            ...(!lead.doNotContact && lead.gdprConsent && lead.gdprConsentAt
              ? { consents: { create: grant(tenantId, 'LEAD_CONVERSION', lead.gdprConsentAt) } }
              : {}),
            tags: lead.tags,
          },
        });

        let deal: Deal | null = null;
        if (dealStage) {
          deal = await tx.deal.create({
            data: {
              tenantId,
              ownerId: lead.ownerId,
              accountId: account.id,
              pipelineId: input.pipelineId as string,
              stageId: input.stageId as string,
              name: input.dealName ?? `${account.name} Opportunity`,
              amount: new Prisma.Decimal(input.dealAmount ?? 0),
              expectedCloseDate: input.expectedCloseDate ? new Date(input.expectedCloseDate) : undefined,
              currency: dealStage.pipeline.currency,
              customFields:(input.dealFields??{}) as Prisma.InputJsonValue,
              probability: effectiveProbability({ stage: dealStage }),
              forecastCategory: deriveForecastCategory(dealStage.probability),
              contacts: { create: [{ tenantId, contactId: contact.id, isPrimary: true }] },
            },
          });
        }

        // Preserve the original lead timeline and surface its work on the converted records.
        const links = { contactId:contact.id, accountId:account.id, ...(deal ? {dealId:deal.id} : {}) };
        const unlinked = { leadId:id, contactId:null, accountId:null, dealId:null };
        await tx.activity.updateMany({ where: { ...unlinked, tenantId }, data: links });
        await tx.note.updateMany({ where: { ...unlinked, tenantId }, data: links });
        await tx.lead.update({
          where: { id },
          data: {
            status: 'CONVERTED',
            convertedAt: new Date(),
            convertedToId: account.id,
          },
        });

        const refreshed = await tx.lead.findFirstOrThrow({ where: { id } });
        await syncCapacity(tx, tenantId, refreshed.assignedTo);
        await tx.idempotencyKey.create({
          data: { tenantId, key, statusCode: 200, response: { accountId: account.id, contactId: contact.id, dealId: deal?.id ?? null } },
        });
        return { lead: refreshed, account, contact, deal, replay: false };
      });

      if (result.replay) return result;

      // Conversion uses tx.deal.create directly, bypassing the normal deal
      // creation snapshot. Keep the first amount, stage and deadline visible.
      if (result.deal) {
        await recordCreateSnapshot(prisma, tenantId, 'deal', result.deal.id,
          result.deal as unknown as Record<string, unknown>, result.lead.ownerId, 'Lead conversion');
      }

      // Publish explicit conversion event for downstream listeners
      await producer
        .publish(TOPICS.LEADS, {
          type: 'lead.converted',
          tenantId,
          payload: {
            leadId: result.lead.id,
            accountId: result.account.id,
            contactId: result.contact.id,
            dealId: result.deal?.id,
            ownerId: result.lead.ownerId,
          },
        })
        .catch(() => undefined);

      // `deal.created` for the deal this conversion creates is published by the
      // Prisma extension's outbox write for the `tx.deal.create` above, so it is
      // not published here. See the note in deals.service.ts createDeal for why
      // there is only one publisher. The outbox write does happen inside that
      // interactive transaction: Prisma 5.22.0 `$extends` query hooks run for
      // operations issued on the tx client (measured, not assumed), so removing
      // this publish does not leave conversion publishing nothing at all.

      // Compute data quality for converted records (fire-and-forget)
      updateAccountDataQuality(prisma, result.account.id).catch(() => undefined);
      updateContactDataQuality(prisma, result.contact.id).catch(() => undefined);
      if (result.deal) updateDealDataQuality(prisma, result.deal.id).catch(() => undefined);

      return result;
    },
  };
}

export type LeadsService = ReturnType<typeof createLeadsService>;
