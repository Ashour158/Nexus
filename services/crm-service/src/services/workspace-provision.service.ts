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

export type ProvisionOutcome =
  | { status: 'provisioned'; pipelineId: string; accounts: number; contacts: number; deals: number }
  | { status: 'already-provisioned'; pipelineId: string };

export function createWorkspaceProvisionService(prisma: CrmPrisma) {
  const pipelines = createPipelinesService(prisma);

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
      if (existing) return { status: 'already-provisioned', pipelineId: existing.id };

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
      const accounts: string[] = [];
      for (const account of spec.samples?.accounts ?? []) {
        const row = await prisma.account.create({
          data: {
            tenantId,
            ownerId: spec.ownerId,
            name: account.name,
            industry: account.industry,
            tags: [SAMPLE_TAG],
          },
          select: { id: true },
        });
        accounts.push(row.id);
      }

      let contacts = 0;
      for (const contact of spec.samples?.contacts ?? []) {
        const accountId = accounts[contact.accountIndex];
        if (!accountId) continue;
        await prisma.contact.create({
          data: {
            tenantId,
            ownerId: spec.ownerId,
            accountId,
            firstName: contact.firstName,
            lastName: contact.lastName,
            email: contact.email,
            tags: [SAMPLE_TAG],
          },
        });
        contacts += 1;
      }

      let deals = 0;
      for (const deal of spec.samples?.deals ?? []) {
        const accountId = accounts[deal.accountIndex];
        const stage = stageRows[deal.stageIndex];
        if (!accountId || !stage) continue;
        await prisma.deal.create({
          data: {
            tenantId,
            ownerId: spec.ownerId,
            accountId,
            pipelineId: pipeline.id,
            stageId: stage.id,
            name: deal.name,
            amount: deal.amount,
            currency: spec.pipeline.currency ?? 'USD',
            source: SAMPLE_TAG,
            tags: [SAMPLE_TAG],
          },
        });
        deals += 1;
      }

      return {
        status: 'provisioned',
        pipelineId: pipeline.id,
        accounts: accounts.length,
        contacts,
        deals,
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
