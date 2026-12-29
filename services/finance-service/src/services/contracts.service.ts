import { renewalDays } from '../lib/renewal-period.js';
import { assertStatusUpdate } from '../lib/revenue-state.js';
import { checkBillingCurrency } from '../lib/settlement-engine.js';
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

async function generateContractNumber(
  prisma: FinancePrisma,
  tenantId: string
): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `CTR-${year}-`;
  const last = await prisma.contract.findFirst({
    where: { tenantId, contractNumber: { startsWith: prefix } },
    orderBy: { createdAt: 'desc' },
  });
  const seq = last ? Number(last.contractNumber.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(seq).padStart(6, '0')}`;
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
      checkBillingCurrency(data.currency);
      await validateProducts(tenantId,data.lineItems);
      const contractNumber = await generateContractNumber(prisma, tenantId);
      const created = await prisma.contract.create({
        data: {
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
        },
      });
      producer.publish(TOPICS.CONTRACTS, {
        type: 'contract.created',
        tenantId,
        contractId: created.id,
        contractNumber: created.contractNumber,
        accountId: created.accountId,
        totalValue: created.totalValue.toString(),
        currency: created.currency,
      }).catch((err: unknown) => console.error('[contracts.service] Kafka publish failed', err));
      return created;
    },

    async updateContract(
      tenantId: string,
      id: string,
      data: UpdateContractInput & { expectedVersion?: number }
    ): Promise<Contract> {
      const existing = await loadOrThrow(tenantId, id);
      validateDates(data.startDate === undefined ? existing.startDate : data.startDate,
        data.endDate === undefined ? existing.endDate : data.endDate);
      assertStatusUpdate('contract', existing.status, data.status);
      checkBillingCurrency(data.currency ?? existing.currency);
      if (existing.status !== 'DRAFT' && (data.terms !== undefined || data.lineItems !== undefined ||
          (data.currency !== undefined && data.currency !== existing.currency) || data.customFields?.importantClauses !== undefined)) {
        throw new BusinessRuleError('Changes to contract terms and products require a draft.');
      }
      if(data.lineItems) await validateProducts(tenantId,data.lineItems);
      if (existing.status === 'ACTIVE' && data.totalValue !== undefined) {
        throw new BusinessRuleError('Cannot change value of an active contract');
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
        if (existing.status === 'ACTIVE') {
          const eligible = await callInternalService<{ data: { id: string; eligible: boolean }[] }>({
            service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
            method: 'POST', path: '/api/v1/internal/statement-names', tenantId,
            body: { ids: [data.ownerId], renewalOwnersOnly: true },
          });
          if (!eligible.data.some(user => user.id === data.ownerId && user.eligible === true)) {
            throw new BusinessRuleError('Choose an active workspace member with contract read access.');
          }
        }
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
      data: SignContractInput
    ): Promise<Contract> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'ACTIVE') {
        throw new ConflictError('Contract', 'already signed');
      }
      if (existing.status === 'EXPIRED' || existing.status === 'TERMINATED') {
        throw new BusinessRuleError('Cannot sign a closed contract');
      }
      checkBillingCurrency(existing.currency);
      const maker = (existing.customFields as Record<string, unknown> | null)?.preparedBy ?? existing.ownerId;
      if (maker === data.signedById || existing.ownerId === data.signedById) {
        throw new BusinessRuleError('A different authorized signer must review and activate this contract.');
      }
      const signed = await prisma.contract.update({
        where: { id, tenantId, version: existing.version, deletedAt: null },
        data: {
          status: 'ACTIVE',
          signedAt: new Date(),
          signedById: data.signedById,
          signatureData: (data.signatureData ?? {}) as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
      });
      producer.publish(TOPICS.CONTRACTS, {
        type: 'contract.signed',
        tenantId,
        contractId: signed.id,
        contractNumber: signed.contractNumber,
        accountId: signed.accountId,
        signedById: signed.signedById,
        signedAt: signed.signedAt?.toISOString(),
      }).catch((err: unknown) => console.error('[contracts.service] Kafka publish failed', err));
      return signed;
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
      await prisma.contract.update({ where: { id }, data: { deletedAt: new Date() } });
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
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'TERMINATED') return existing;
      const terminated = await prisma.contract.update({
        where: { id },
        data: { status: 'TERMINATED', version: { increment: 1 } },
      });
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
