import { renewalDays } from '../lib/renewal-period.js';
import { recordSettlement } from '../lib/settlement-events.js';
import { prepareNextTerm, verifyTermForSigning, guardRenewalFields } from './renewal-handoff.js';
import { assertStatusUpdate } from '../lib/revenue-state.js';
import { checkDocumentCurrency, Money, storable } from '../lib/settlement-engine.js';
import type { PaginatedResult } from '@nexus/shared-types';
import { NexusError, callInternalService, BusinessRuleError, ConflictError, NotFoundError } from '@nexus/service-utils';
import type {
  ContractListQuery,
  CreateContractInput,
  SignContractInput,
  UpdateContractInput,
} from '@nexus/validation';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { Contract } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';

const producer = new NexusProducer('finance-service-contracts');

type ContractListFilters = Omit<
  ContractListQuery,
  'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'
>;

interface ListPagination {
  page: number;
  limit: number;
  sortBy?: string;
  sortDir: 'asc' | 'desc';
}

// Seed from the highest legacy suffix (including archived contracts). The
// upsert serializes concurrent writers, and a failed insert rolls it back.
async function generateContractNumber(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
  const year = String(new Date().getUTCFullYear());
  const prefix = 'CTR-' + year + '-';
  const suffixPattern = '^' + prefix + '[0-9]{6,9}$';
  const [row] = await tx.$queryRaw<{ nextSequence: number }[]>`
    INSERT INTO "DocumentSequence" ("tenantId", "entity", "period", "nextSequence", "updatedAt")
    SELECT ${tenantId}, 'contract', ${year},
           COALESCE(MAX(split_part("contractNumber", '-', 3)::integer), 0) + 2, now()
    FROM "Contract" WHERE "tenantId" = ${tenantId} AND "contractNumber" ~ ${suffixPattern}
    ON CONFLICT ("tenantId", "entity", "period") DO UPDATE
    SET "nextSequence" = GREATEST("DocumentSequence"."nextSequence" + 1, EXCLUDED."nextSequence"),
        "updatedAt" = now()
    RETURNING "nextSequence"
  `;
  if (!row) throw new BusinessRuleError('Contract numbering is unavailable.');
  return prefix + String(Number(row.nextSequence) - 1).padStart(6, '0');
}

function checkContractValue(currency: string, total: string | number, items: unknown) {
  checkDocumentCurrency(currency);
  storable(new Money(total), currency);
  if (Array.isArray(items)) {
    for (const line of items) {
      if (line?.unitPrice != null) storable(new Money(line.unitPrice), currency);
    }
  }
}

function buildWhere(
  tenantId: string,
  filters: ContractListFilters
): Prisma.ContractWhereInput {
  const where: Prisma.ContractWhereInput = { tenantId, deletedAt: null };
  if (filters.accountId) where.accountId = filters.accountId;
  if (filters.status) where.status = filters.status;
  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { contractNumber: { contains: q, mode: 'insensitive' } },
    ];
  }
  return where;
}

export function createContractsService(prisma: FinancePrisma) {
  async function validateOwner(tenantId: string, ownerId: string, renewalOwner = false) {
    const directory = await callInternalService<{ data: { id: string; eligible?: boolean }[] }>({
      service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
      method: 'POST', path: '/api/v1/internal/statement-names', tenantId,
      body: { ids: [ownerId], ...(renewalOwner && { renewalOwnersOnly: true }) },
    });
    if (!directory.data.some(user => user.id === ownerId && (!renewalOwner || user.eligible === true))) {
      throw new BusinessRuleError(renewalOwner
        ? 'Choose an active workspace member with contract read access.'
        : 'Choose a contract owner from this workspace.');
    }
  }
  async function validateProducts(tenantId:string, lines:CreateContractInput['lineItems']) {
    const ids=[...new Set(lines.flatMap(line=>line.productId ? [line.productId] : []))];
    if (ids.length && await prisma.product.count({where:{tenantId,id:{in:ids},isActive:true}})!==ids.length) {
      throw new BusinessRuleError('Choose active products in this workspace.');
    }
  }
  async function loadOrThrow(tenantId: string, id: string): Promise<Contract> {
    const row = await prisma.contract.findFirst({ where: { id, tenantId, deletedAt: null } });
    if (!row) throw new NotFoundError('Contract', id);
    return row;
  }

  return {
    async listContracts(
      tenantId: string,
      filters: ContractListFilters,
      pagination: ListPagination
    ): Promise<PaginatedResult<Contract>> {
      const where = buildWhere(tenantId, filters);
      const [total, rows] = await Promise.all([
        prisma.contract.count({ where }),
        prisma.contract.findMany({
          where,
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy: [{ createdAt: pagination.sortDir ?? 'desc' }, { id: 'asc' }],
        }),
      ]);
      return toPaginatedResult(rows, total, pagination.page, pagination.limit);
    },

    async getContractById(tenantId: string, id: string): Promise<Contract> {
      return loadOrThrow(tenantId, id);
    },

    async createContract(
      tenantId: string,
      data: CreateContractInput, actorId?: string
    ): Promise<Contract> {
      validateDates(data.startDate, data.endDate);
      guardRenewalFields(data.customFields);
      checkContractValue(data.currency, data.totalValue, data.lineItems);
      await validateProducts(tenantId,data.lineItems);
      await validateOwner(tenantId, data.ownerId);
      return prisma.$transaction(async tx => {
        const contractNumber = await generateContractNumber(tx, tenantId);
        const created = await tx.contract.create({ data: {
          tenantId,
          accountId: data.accountId,
          ownerId: data.ownerId,
          contractNumber,
          name: data.name,
          status: 'DRAFT',
          startDate: data.startDate ? new Date(data.startDate) : null,
          endDate: data.endDate ? new Date(data.endDate) : null,
          autoRenew: data.autoRenew,
          renewalTermDays: renewalDays(data),
          currency: data.currency,
          totalValue: new Prisma.Decimal(data.totalValue),
          terms: data.terms ?? null,
          lineItems: data.lineItems as unknown as Prisma.InputJsonValue,
          customFields: { ...data.customFields, preparedBy: actorId ?? data.ownerId } as Prisma.InputJsonValue,
        } });
        await recordSettlement(tx, tenantId, actorId ?? data.ownerId, 'contract.created', created.id, {
          contractId: created.id, contractNumber, accountId: created.accountId,
          totalValue: created.totalValue.toString(), currency: created.currency,
        });
        return created;
      });
    },

    async prepareNextContract(
      tenantId: string, actorId: string, id: string, quoteId: string, expectedVersion: number, owners?: string[],
    ) {
      return prisma.$transaction(tx => prepareNextTerm(tx, {
        tenantId, actorId, id, quoteId, expectedVersion, owners,
      }, generateContractNumber));
    },

    async updateContract(
      tenantId: string,
      id: string,
      data: UpdateContractInput & { expectedVersion?: number }
    ): Promise<Contract> {
      const existing = await loadOrThrow(tenantId, id);
      guardRenewalFields(data.customFields);
      if ((existing.customFields as Record<string, unknown> | null)?.renewalHandoff &&
          Object.keys(data).some(key => !['expectedVersion', 'ownerId'].includes(key))) {
        throw new BusinessRuleError('A renewal carries the accepted order terms. Only its owner can change.');
      }
      validateDates(data.startDate === undefined ? existing.startDate : data.startDate,
        data.endDate === undefined ? existing.endDate : data.endDate);
      assertStatusUpdate('contract', existing.status, data.status);
      if (data.status === 'TERMINATED' && data.status !== existing.status) {
        throw new BusinessRuleError('Use the contract termination action.');
      }
      if (existing.status !== 'DRAFT' && (data.terms !== undefined || data.lineItems !== undefined ||
          data.totalValue !== undefined || data.startDate !== undefined || data.endDate !== undefined ||
          (data.accountId !== undefined && data.accountId !== existing.accountId) ||
          (data.currency !== undefined && data.currency !== existing.currency) || data.customFields?.importantClauses !== undefined)) {
        throw new BusinessRuleError('Changes to contract terms and products require a draft.');
      }
      if(data.lineItems) await validateProducts(tenantId,data.lineItems);
      if (data.currency !== undefined || data.totalValue !== undefined || data.lineItems !== undefined) {
        checkContractValue(data.currency ?? existing.currency, data.totalValue ?? String(existing.totalValue),
          data.lineItems ?? existing.lineItems);
      }
      const update: Prisma.ContractUpdateInput = { version: { increment: 1 } };
      if (data.accountId !== undefined) {
        update.accountId = data.accountId;
        if (data.accountId !== existing.accountId) update.renewalDealId = null;
      }
      if (data.expectedVersion !== undefined && data.expectedVersion !== existing.version) {
        throw new NexusError('CONFLICT', 'Contract changed. Refresh before handing off the renewal.', 409);
      }
      if (data.ownerId !== undefined && data.ownerId !== existing.ownerId) {
        await validateOwner(tenantId, data.ownerId, existing.status === 'ACTIVE');
        update.ownerId = data.ownerId;
      }
      if (data.name !== undefined) update.name = data.name;
      if (data.status !== undefined) update.status = data.status;
      if (data.startDate !== undefined) {
        update.startDate = data.startDate ? new Date(data.startDate) : null;
      }
      if (data.endDate !== undefined) {
        update.endDate = data.endDate ? new Date(data.endDate) : null;
      }
      if (data.autoRenew !== undefined) update.autoRenew = data.autoRenew;
      if (data.renewalTermDays !== undefined) {
        update.renewalTermDays = data.renewalTermDays;
      }
      if (data.currency !== undefined) update.currency = data.currency;
      if (data.totalValue !== undefined) {
        update.totalValue = new Prisma.Decimal(data.totalValue);
      }
      if (data.terms !== undefined) update.terms = data.terms;
      if (data.lineItems !== undefined) {
        update.lineItems = data.lineItems as unknown as Prisma.InputJsonValue;
      }
      if (data.customFields !== undefined) {
        update.customFields = { ...(existing.customFields as Record<string, unknown> | null), ...data.customFields, preparedBy: (existing.customFields as Record<string, unknown> | null)?.preparedBy ?? existing.ownerId } as Prisma.InputJsonValue;
      }
      try {
        return await prisma.contract.update({
          where: { id, tenantId, deletedAt: null, version: existing.version }, data: update,
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'P2025') {
          throw new NexusError('CONFLICT', 'Contract changed. Refresh before retrying.', 409);
        }
        throw error;
      }
    },

    async signContract(
      tenantId: string,
      id: string,
      data: SignContractInput & { signedById: string }
    ): Promise<Contract> {
      const existing = await loadOrThrow(tenantId, id);
      const stale = () => new NexusError('CONFLICT', 'Contract changed. Review the latest revision before signing.', 409);
      if (existing.version !== data.expectedVersion) throw stale();
      if (existing.status === 'ACTIVE') {
        throw new ConflictError('Contract', 'already signed');
      }
      if (!['DRAFT', 'PENDING_SIGNATURE'].includes(existing.status)) {
        throw new BusinessRuleError('Cannot sign a closed contract');
      }
      checkDocumentCurrency(existing.currency);
      const maker = (existing.customFields as Record<string, unknown> | null)?.preparedBy ?? existing.ownerId;
      if (maker === data.signedById || existing.ownerId === data.signedById) {
        throw new BusinessRuleError('A different authorized signer must review and activate this contract.');
      }
      checkContractValue(existing.currency, String(existing.totalValue), existing.lineItems);
      return prisma.$transaction(async tx => {
        await verifyTermForSigning(tx, existing);
        const signed = await tx.contract.update({
          where: { id, tenantId, version: data.expectedVersion, status: existing.status, deletedAt: null },
          data: {
            status: 'ACTIVE',
            signedAt: new Date(),
            signedById: data.signedById,
            signatureData: (data.signatureData ?? {}) as Prisma.InputJsonValue,
            version: { increment: 1 },
          },
        }).catch((error: unknown) => {
          if ((error as { code?: string }).code === 'P2025') throw stale();
          throw error;
        });
        await recordSettlement(tx, tenantId, data.signedById, 'contract.signed', id, {
          contractId: id, contractNumber: signed.contractNumber, accountId: signed.accountId,
          signedById: signed.signedById, signedAt: signed.signedAt!.toISOString(),
          reviewedVersion: data.expectedVersion, version: signed.version,
        });
        return signed;
      });
    },

    /**
     * RR-H15 — void/delete a contract. Only a DRAFT contract may be hard-deleted;
     * a signed (ACTIVE) or already-closed (EXPIRED/TERMINATED) contract is an
     * immutable commercial record and must be terminated via `terminateContract`
     * instead. Returns the deleted contract id.
     */
    async deleteContract(tenantId: string, id: string): Promise<{ id: string; deleted: true }> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status !== 'DRAFT') {
        throw new BusinessRuleError(
          `Only draft contracts can be deleted (status ${existing.status}); terminate signed contracts instead`
        );
      }
      // Soft-delete: stamp instead of removing the row, so the draft stays
      // recoverable and referential history (numbering, audits) survives.
      await prisma.contract.update({
        where: { id, tenantId, status: 'DRAFT', deletedAt: null, version: existing.version },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      producer.publish(TOPICS.CONTRACTS, {
        type: 'contract.deleted',
        tenantId,
        contractId: existing.id,
        contractNumber: existing.contractNumber,
        accountId: existing.accountId,
      }).catch((err: unknown) => console.error('[contracts.service] Kafka publish failed', err));
      return { id, deleted: true };
    },

    async terminateContract(tenantId: string, id: string): Promise<Contract> {
      // Serialize against co-term amendments and renewal generation. Cancellation
      // requires a separate invoice permission, so never silently cancel a plan.
      const { terminated, replay } = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Contract" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
        const current = await tx.contract.findFirst({ where: { id, tenantId, deletedAt: null } });
        if (!current) throw new NotFoundError('Contract', id);
        if (current.status === 'TERMINATED') return { terminated: current, replay: true };
        if (await tx.subscription.findFirst({
          where: { tenantId, contractId: id, status: { notIn: ['CANCELLED', 'EXPIRED'] } }, select: { id: true },
        })) throw new BusinessRuleError('Cancel the remaining subscriptions before terminating this contract.');
        const terminated = await tx.contract.update({
          where: { id, tenantId, deletedAt: null, version: current.version },
          data: { status: 'TERMINATED', autoRenew: false, version: { increment: 1 } },
        });
        return { terminated, replay: false };
      });
      if (replay) return terminated;
      producer.publish(TOPICS.CONTRACTS, {
        type: 'contract.terminated',
        tenantId,
        contractId: terminated.id,
        contractNumber: terminated.contractNumber,
        accountId: terminated.accountId,
      }).catch((err: unknown) => console.error('[contracts.service] Kafka publish failed', err));
      return terminated;
    },
  };
}

export type ContractsService = ReturnType<typeof createContractsService>;

function validateDates(start?: string | Date | null, end?: string | Date | null) {
  if (start && end && new Date(end).getTime() < new Date(start).getTime()) {
    throw new BusinessRuleError('Contract end date cannot be before its start date.');
  }
}
