/**
 * Workspace provisioning: the records a brand-new tenant needs in order to see a
 * working product instead of an empty one.
 *
 * This is a CROSS-TENANT WRITE PRIMITIVE and is treated as one. It takes a tenant
 * id from its caller (auth-service, at the moment it creates the tenant) and
 * writes records under it. Nothing here derives the tenant from a session,
 * because at that moment there is no session: the caller passes the id it has
 * just created. Every write carries that id explicitly, and the route that
 * exposes this refuses a request whose `tenantId` body field disagrees with the
 * `x-tenant-id` header, so a caller cannot provision one tenant while believing
 * it provisioned another.
 *
 * Sample records carry SAMPLE_TAG so they can be told apart from real data and
 * removed. `removeSamples` deletes the marked records and leaves the pipeline and
 * its stages in place: the structure is what the tenant keeps, the demo rows are
 * what it discards.
 */

import type { CrmPrisma } from '../prisma.js';
import { computeBlindIndex } from '@nexus/security';
import { createPipelinesService } from './pipelines.service.js';

/** Tag every seeded record carries. Well-known, greppable, safe to filter on. */
export const SAMPLE_TAG = 'nexus:sample';

export interface ProvisionStageSpec {
  name: string;
  order: number;
  probability?: number;
  /** Days a deal may sit in this stage before it is flagged rotten. Default 14. */
  rottenDays?: number;
  /** Stage colour, stored as given. Default '#94a3b8'. */
  color?: string;
  /** Field names a deal must carry to enter this stage. Stored on the stage. */
  requiredFields?: string[];
  isWon?: boolean;
  isLost?: boolean;
}

export interface ProvisionSpec {
  /** Owner for seeded records: the user the caller just created as tenant admin. */
  ownerId: string;
  pipeline: {
    name: string;
    type?: string;
    currency?: string;
    description?: string;
    stages: ProvisionStageSpec[];
  };
  samples?: {
    accounts?: Array<{ name: string; industry?: string }>;
    contacts?: Array<{ firstName: string; lastName: string; email?: string; accountIndex: number }>;
    deals?: Array<{ name: string; amount: number; accountIndex: number; stageIndex: number }>;
  };
}

export interface ProvisionSampleCounts {
  accounts: number;
  contacts: number;
  deals: number;
}

export type ProvisionOutcome =
  | ({ status: 'provisioned'; pipelineId: string } & ProvisionSampleCounts)
  | ({ status: 'already-provisioned'; pipelineId: string } & ProvisionSampleCounts);

/**
 * What a brand-new workspace starts with.
 *
 * One sales pipeline with five stages, each carrying the fields a deal must have
 * before it may enter that stage, plus a handful of sample records so the product
 * shows something on the first screen instead of an empty table. The samples are
 * tagged with {@link SAMPLE_TAG} and can be removed in one call
 * (`/internal/workspace-provision/samples/remove`), so turning them on is the
 * reversible choice; a workspace with no data is not a product a person can
 * evaluate.
 *
 * This is a default, not a template system. A caller that wants something else
 * sends its own spec; auth-service, at signup, sends none and gets this.
 */
export const DEFAULT_WORKSPACE_SPEC: Omit<ProvisionSpec, 'ownerId'> = {
  pipeline: {
    name: 'Sales Pipeline',
    type: 'sales',
    currency: 'USD',
    description: 'The pipeline a new workspace starts with. Rename it, or edit its stages, in Settings -> Pipelines.',
    stages: [
      { name: 'Qualification', order: 0, probability: 10, rottenDays: 14, color: '#94a3b8', requiredFields: ['amount', 'closeDate'] },
      { name: 'Needs Analysis', order: 1, probability: 25, rottenDays: 14, color: '#60a5fa', requiredFields: ['amount', 'closeDate', 'accountId'] },
      { name: 'Proposal', order: 2, probability: 50, rottenDays: 10, color: '#a78bfa', requiredFields: ['amount', 'closeDate', 'accountId'] },
      { name: 'Negotiation', order: 3, probability: 75, rottenDays: 7, color: '#fbbf24', requiredFields: ['amount', 'closeDate', 'accountId'] },
      { name: 'Closed Won', order: 4, probability: 100, rottenDays: 0, color: '#34d399', requiredFields: ['amount'], isWon: true },
    ],
  },
  samples: {
    accounts: [
      { name: 'Northwind Trading', industry: 'Distribution' },
      { name: 'Cedar & Co', industry: 'Retail' },
    ],
    contacts: [
      { firstName: 'Layla', lastName: 'Hassan', email: 'layla.hassan@northwind.example', accountIndex: 0 },
      { firstName: 'Omar', lastName: 'Farouk', email: 'omar.farouk@cedar.example', accountIndex: 1 },
    ],
    deals: [
      { name: 'Northwind renewal', amount: 48000, accountIndex: 0, stageIndex: 2 },
      { name: 'Cedar rollout', amount: 12500, accountIndex: 1, stageIndex: 1 },
      { name: 'Northwind expansion', amount: 9000, accountIndex: 0, stageIndex: 0 },
    ],
  },
};

export function createWorkspaceProvisionService(prisma: CrmPrisma) {
  const pipelines = createPipelinesService(prisma);

  /**
   * Create the sample records that are missing, and leave the ones already there.
   *
   * Matched by a stable natural key inside the tenant and the SAMPLE_TAG (account
   * name, contact email, deal name), so a retry after a partial run converges: it
   * adds what the previous attempt did not reach and never duplicates what it did.
   * The counts returned are what exists afterwards, not what this call created.
   */
  async function ensureSamples(
    tenantId: string,
    spec: ProvisionSpec,
    pipelineId: string,
    stageRows: Array<{ id: string; order: number }>
  ): Promise<ProvisionSampleCounts> {
    const accountIds: string[] = [];
    let accounts = 0;
    for (const account of spec.samples?.accounts ?? []) {
      const found = await prisma.account.findFirst({
        where: { tenantId, name: account.name, tags: { has: SAMPLE_TAG } },
        select: { id: true },
      });
      const row =
        found ??
        (await prisma.account.create({
          data: {
            tenantId,
            ownerId: spec.ownerId,
            name: account.name,
            industry: account.industry,
            tags: [SAMPLE_TAG],
          },
          select: { id: true },
        }));
      accountIds.push(row.id);
      accounts += 1;
    }

    let contacts = 0;
    for (const contact of spec.samples?.contacts ?? []) {
      const accountId = accountIds[contact.accountIndex];
      if (!accountId) continue;
      const emailHash = contact.email ? computeBlindIndex(contact.email) : null;
      const found = emailHash
        ? await prisma.contact.findFirst({
            where: { tenantId, emailHash, tags: { has: SAMPLE_TAG } },
            select: { id: true },
          })
        : null;
      if (!found) {
        await prisma.contact.create({
          data: {
            tenantId,
            ownerId: spec.ownerId,
            accountId,
            firstName: contact.firstName,
            lastName: contact.lastName,
            email: contact.email,
            emailHash,
            tags: [SAMPLE_TAG],
          },
        });
      }
      contacts += 1;
    }

    let deals = 0;
    for (const deal of spec.samples?.deals ?? []) {
      const accountId = accountIds[deal.accountIndex];
      const stage = stageRows[deal.stageIndex];
      if (!accountId || !stage) continue;
      const found = await prisma.deal.findFirst({
        where: { tenantId, name: deal.name, source: SAMPLE_TAG },
        select: { id: true },
      });
      if (!found) {
        await prisma.deal.create({
          data: {
            tenantId,
            ownerId: spec.ownerId,
            accountId,
            pipelineId,
            stageId: stage.id,
            name: deal.name,
            amount: deal.amount,
            currency: spec.pipeline.currency ?? 'USD',
            source: SAMPLE_TAG,
            tags: [SAMPLE_TAG],
          },
        });
      }
      deals += 1;
    }

    return { accounts, contacts, deals };
  }

  return {
    /**
     * Create the pipeline, its stages and the marked sample records for one
     * tenant. Idempotent on the pipeline name: a second call for the same tenant
     * returns `already-provisioned` instead of creating a duplicate.
     */
    async provisionWorkspace(tenantId: string, spec: ProvisionSpec): Promise<ProvisionOutcome> {
      const existing = await prisma.pipeline.findFirst({
        where: { tenantId, name: spec.pipeline.name },
        select: { id: true },
      });
      if (existing) {
        // A retry must converge, not stop. The first run can die after the
        // pipeline and before the samples, and returning early would leave that
        // tenant half-provisioned for ever: the pipeline exists, so every later
        // call would short-circuit on it. Ensure the samples instead; each row is
        // matched by name (or email for a contact) before it is created, so
        // running this twice adds nothing twice.
        const pipelineRow = await prisma.pipeline.findFirst({
          where: { tenantId, id: existing.id },
          select: { id: true, stages: { select: { id: true, order: true } } },
        });
        const existingStages = [...(pipelineRow?.stages ?? [])].sort((a, b) => a.order - b.order);
        const ensured = await ensureSamples(tenantId, spec, existing.id, existingStages);
        return { status: 'already-provisioned', pipelineId: existing.id, ...ensured };
      }

      const pipeline = await pipelines.createPipeline(tenantId, {
        name: spec.pipeline.name,
        type: spec.pipeline.type ?? 'sales',
        currency: spec.pipeline.currency ?? 'USD',
        description: spec.pipeline.description,
        isDefault: true,
        isActive: true,
        stages: spec.pipeline.stages.map((s) => ({
          name: s.name,
          order: s.order,
          probability: s.probability ?? 0,
          rottenDays: s.rottenDays ?? 14,
          color: s.color ?? '#94a3b8',
          requiredFields: s.requiredFields ?? [],
          isWon: s.isWon,
          isLost: s.isLost,
        })),
      });

      const stageRows = [...(pipeline.stages ?? [])].sort((a, b) => a.order - b.order);
      const ensured = await ensureSamples(tenantId, spec, pipeline.id, stageRows);

      return {
        status: 'provisioned',
        pipelineId: pipeline.id,
        ...ensured,
      };
    },

    /**
     * Delete every record tagged SAMPLE_TAG for one tenant. The pipeline and its
     * stages are deliberately untouched: a tenant that has started using the
     * product keeps its structure and loses only the demo rows.
     */
    async removeSamples(tenantId: string): Promise<{ deals: number; contacts: number; accounts: number }> {
      const deals = await prisma.deal.deleteMany({ where: { tenantId, tags: { has: SAMPLE_TAG } } });
      const contacts = await prisma.contact.deleteMany({ where: { tenantId, tags: { has: SAMPLE_TAG } } });
      const accounts = await prisma.account.deleteMany({ where: { tenantId, tags: { has: SAMPLE_TAG } } });
      return { deals: deals.count, contacts: contacts.count, accounts: accounts.count };
    },
  };
}
