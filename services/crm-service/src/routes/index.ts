import type {JwtPayload} from '@nexus/shared-types';
import {getReadBlockedFields} from '../lib/write-guards.js';
import { removeDealProjectionCopies } from '../lib/deal-projection.js';
import { registerGovernanceRoutes } from './internal-governance.routes.js';
import { registerRecordVisibility } from './record-visibility.routes.js';
import { registerPublicObjectReads } from './public-object-reads.js';
import type { FastifyInstance } from 'fastify';
import type { NexusProducer } from '@nexus/kafka';
import type { CrmPrisma } from '../prisma.js';
import { registerDealsRoutes } from './deals.routes.js';
import { registerDealLineItemsRoutes } from './deal-line-items.routes.js';
import { registerAccountHierarchyRoutes } from './account-hierarchy.routes.js';
import { registerAccountContactRelationsRoutes } from './account-contact-relations.routes.js';
import { registerStakeholderRoutes } from './stakeholders.routes.js';
import { registerDealRoomRoutes } from './deal-room.routes.js';
import { registerDeskBridge } from './desk-bridge.routes.js';
import { registerAccountsRoutes } from './accounts.routes.js';
import { registerContactsRoutes } from './contacts.routes.js';
import { registerLeadsRoutes } from './leads.routes.js';
import { registerPipelinesRoutes } from './pipelines.routes.js';
import { registerActivitiesRoutes } from './activities.routes.js';
import { registerNotesRoutes } from './notes.routes.js';
import { registerEmailThreadsRoutes } from './email-threads.routes.js';
import { registerCrmReportsRoutes } from './reports.routes.js';
import { registerBulkRoutes } from './bulk.routes.js';
import { registerDedupRoutes } from './dedup.routes.js';
import { registerDealDedupRoutes } from './deal-dedup.routes.js';
import { registerDuplicateRulesRoutes } from './duplicate-rules.routes.js';
import { createDedupService } from '../services/dedup.service.js';
import { registerScoringRoutes } from './scoring.routes.js';
import { registerForecastRoutes } from './forecast.routes.js';
import { registerEnrichmentRoutes } from './enrichment.routes.js';
import { registerCustomFieldsRoutes } from './custom-fields.routes.js';
import { registerInternalReportingRoutes } from './internal-reporting.routes.js';
import { registerCrmInternalRoutes } from './internal.routes.js';
import { registerInternalWorkspaceProvisionRoutes } from './internal-workspace-provision.routes.js';
import { registerInternalAutomationRoutes } from './internal-automation.routes.js';
import { registerInternalSearchSourceRoutes } from './internal-search-source.routes.js';
import { registerInternalEmailSyncRoutes } from './internal-email-sync.routes.js';
import { registerWinLossRoutes } from './win-loss.routes.js';
import { registerFieldHistoryRoutes } from './field-history.routes.js';
import { registerValidationRulesRoutes } from './validation-rules.routes.js';
import { registerFieldPermissionsRoutes } from './field-permissions.routes.js';
import { registerReviewRoutes } from './review.routes.js';
import { registerConsentRoutes } from './consent.routes.js';
import { registerCompaniesRoutes } from './companies.routes.js';
import { registerMeetingsRoutes } from './meetings.routes.js';
import { registerTasksRoutes } from './tasks.routes.js';
import { registerTimelineRoutes } from './timeline.routes.js';
import { registerQuotasRoutes } from './quotas.routes.js';
import { registerFollowersRoutes } from './followers.routes.js';
import { registerSavedViewsRoutes } from './saved-views.routes.js';
import { registerDataQualityRoutes } from './data-quality.routes.js';
import { registerSharingRoutes } from './sharing.routes.js';
import { registerRecordLocksRoutes } from './record-locks.routes.js';
import { registerAssignmentRulesRoutes } from './assignment-rules.routes.js';
import { registerRecycleBinRoutes } from './recycle-bin.routes.js';
import { registerCoreLoopRoutes } from './core-loop.routes.js';

/**
 * Registers every CRM HTTP route under `/api/v1` — Section 34.2 + 34.3.
 */
export async function registerAllRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer,
  /** Raw (unscoped) client. Only the public deal-room link uses it, to bind
   *  app.deal_room_slug before any tenant is known. */
  pinClient: CrmPrisma = prisma
): Promise<void> {
  // These aggregates and line-item totals can reconstruct a hidden deal value.
  app.addHook('preHandler', async (request,reply) => {
    const route = request.routeOptions.url?.replace(/^\/api\/v1/, '') || '';
    if (!/^\/(?:forecast(?:\/|$)|analytics\/win-loss|deals\/:id\/products|deal-products\/|deals\/dedup)/.test(route)) return;
    const jwt = request.user as JwtPayload | undefined;
    if (!jwt?.tenantId) return;
    const hidden = await getReadBlockedFields(prisma,jwt.tenantId,'deal',jwt.roles ?? []);
    if (hidden.has('amount')) return reply.code(403).send({success:false,error:{code:'FORBIDDEN',message:'Deal value access required.',requestId:request.id}});
  });
  app.addHook('preSerialization', async (_request, _reply, payload) => {
    removeDealProjectionCopies(payload);
    return payload;
  });
  const dedupService = createDedupService(prisma, producer);
  await registerAccountHierarchyRoutes(app, prisma);
  await registerAccountContactRelationsRoutes(app, prisma);
  await registerStakeholderRoutes(app, prisma);
  await registerDealRoomRoutes(app, prisma, pinClient);
  await registerDealsRoutes(app, prisma, producer);
  await registerDealLineItemsRoutes(app, prisma, producer);
  registerRecordVisibility(app, prisma);
  await registerAccountsRoutes(app, prisma, producer);
  await registerDeskBridge(app, prisma);
  await registerContactsRoutes(app, prisma, producer);
  await registerLeadsRoutes(app, prisma, producer);
  await registerPipelinesRoutes(app, prisma);
  await registerActivitiesRoutes(app, prisma, producer);
  await registerNotesRoutes(app, prisma);
  await registerCustomFieldsRoutes(app, prisma);
  await registerEmailThreadsRoutes(app, prisma);
  await registerCrmReportsRoutes(app, prisma);
  await registerBulkRoutes(app, prisma, producer);
  await registerDedupRoutes(app, prisma, dedupService);
  await registerDealDedupRoutes(app, prisma, dedupService);
  await registerDuplicateRulesRoutes(app, prisma, dedupService);
  await registerScoringRoutes(app, prisma);
  await registerForecastRoutes(app, prisma);
  await registerEnrichmentRoutes(app, prisma, producer);
  await registerInternalReportingRoutes(app, prisma);
  await registerGovernanceRoutes(app, prisma);
  await registerPublicObjectReads(app, prisma);
  await registerCrmInternalRoutes(app, prisma, producer);
  registerInternalWorkspaceProvisionRoutes(app, prisma);

  await registerInternalEmailSyncRoutes(app, prisma);
  await registerInternalAutomationRoutes(app, prisma, producer);
  await registerInternalSearchSourceRoutes(app, prisma);
  await registerWinLossRoutes(app, prisma);
  await registerFieldHistoryRoutes(app, prisma);
  await registerValidationRulesRoutes(app, prisma);
  await registerFieldPermissionsRoutes(app, prisma);
  await registerReviewRoutes(app, prisma, producer);
  await registerConsentRoutes(app, prisma);
  await registerCompaniesRoutes(app, prisma);
  await registerMeetingsRoutes(app, prisma, producer);
  await registerTasksRoutes(app, prisma, producer);
  await registerTimelineRoutes(app, prisma);
  await registerQuotasRoutes(app, prisma);
  await registerFollowersRoutes(app, prisma);
  await registerSavedViewsRoutes(app, prisma);
  await registerDataQualityRoutes(app, prisma);
  await registerSharingRoutes(app, prisma);
  await registerRecordLocksRoutes(app, prisma);
  await registerAssignmentRulesRoutes(app, prisma, producer);
  await registerRecycleBinRoutes(app, prisma, producer);
  // The web app's core screens (contacts, deals, import, export) call these.
  await registerCoreLoopRoutes(app, prisma, producer);
}
