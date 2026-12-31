/**
 * Which service may ask which other service for what.
 *
 * THE TABLE IS THE BOUNDARY, AND IT DEFAULTS TO NOTHING
 * A mesh capability token names the tenant and the capability it was issued
 * for, and is signed by the calling service, so the callee can trust who is
 * calling. It cannot tell whether that caller was ever meant to make this call:
 * a service that can mint a token can mint one for any capability name. This
 * file answers that question, and only for entries that list the issuer. An
 * entry with an empty `issuers` list accepts no capability token at all, so a
 * route added without a decision here is closed rather than open.
 *
 * WHY THE LISTS ARE MOSTLY EMPTY AT THIS STAGE
 * D1 of the migration is additive: callers still send the shared
 * `x-service-token` and the shared token still works, so nothing here is
 * enforced for a caller that has not moved. Each `issuers` list is filled in
 * when that caller starts minting a capability token (D2), from the issuer the
 * callee actually observes in its counter, not from a guess about what the
 * source appears to call. A name in this file that no call site makes would be
 * an allowlist entry nobody can explain later.
 *
 * COVERAGE IS A TEST, NOT A HABIT
 * `mesh-capability-policy.test.ts` walks the service tree, extracts every
 * internal route registration, and fails when one has no entry here, when an
 * entry has no route (a ratchet, so the table cannot drift), when two entries
 * claim the same route, or when a capability name repeats. A route added
 * tomorrow is a red test, not a silent gap.
 *
 * Route paths are as registered in the service; `normalizeMeshPath` reduces an
 * incoming path and a registered pattern to the same shape before comparison.
 */

/** One internal route and who may call it with a capability token. */
export interface MeshCapabilityEntry {
  /** Service that owns the route. A capability is only valid at its own service. */
  readonly service: string;
  readonly method: string;
  /** Path as registered, e.g. `/internal/accounts/:id`. */
  readonly path: string;
  /** Stable name carried in the token's `cap` claim. */
  readonly capability: string;
  /** Callers allowed to present this capability. Empty means nobody yet. */
  readonly issuers: readonly string[];
}

export const MESH_CAPABILITY_POLICY: readonly MeshCapabilityEntry[] = [
  { service: 'reporting-service', method: 'GET', path: '/internal/public/objects/reports/:id', capability: 'reporting-service.public.objects.reports.id.read', issuers: [] },
  { service: 'reporting-service', method: 'GET', path: '/internal/public/objects/reports', capability: 'reporting-service.public.objects.reports.read', issuers: [] },
  { service: 'analytics-service', method: 'GET', path: '/internal/analytics/activities/summary', capability: 'analytics-service.analytics.activities.summary.read', issuers: [] },
  { service: 'analytics-service', method: 'GET', path: '/internal/analytics/forecast/weighted-pipeline', capability: 'analytics-service.analytics.forecast.weighted-pipeline.read', issuers: [] },
  { service: 'analytics-service', method: 'GET', path: '/internal/analytics/pipeline/summary', capability: 'analytics-service.analytics.pipeline.summary.read', issuers: [] },
  { service: 'analytics-service', method: 'POST', path: '/internal/analytics/query', capability: 'analytics-service.analytics.query.write', issuers: ['reporting-service'] },
  { service: 'analytics-service', method: 'GET', path: '/internal/analytics/revenue/by-rep', capability: 'analytics-service.analytics.revenue.by-rep.read', issuers: [] },
  { service: 'analytics-service', method: 'GET', path: '/internal/analytics/revenue/summary', capability: 'analytics-service.analytics.revenue.summary.read', issuers: [] },
  { service: 'approval-service', method: 'GET', path: '/internal/approval/requests', capability: 'approval-service.approval.requests.read', issuers: [] },
  { service: 'approval-service', method: 'POST', path: '/internal/approval/requests', capability: 'approval-service.approval.requests.write', issuers: [] },
  { service: 'audit-consumer', method: 'GET', path: '/api/v1/internal/audit/internal-operations', capability: 'audit-consumer.audit.internal-operations.read', issuers: [] },
  // Desk uses its dedicated bridge token. No internal mesh caller inherits this access.
  { service: 'auth-service', method: 'POST', path: '/internal/desk/agent-access', capability: 'auth-service.desk.agent-access.write', issuers: [] },
  { service: 'auth-service', method: 'POST', path: '/internal/statement-names', capability: 'auth-service.statement-names.write', issuers: ['approval-service', 'finance-service', 'incentive-service'] },
  { service: 'auth-service', method: 'POST', path: '/internal/report-audience', capability: 'auth-service.report-audience.write', issuers: [] },
  { service: 'auth-service', method: 'PUT', path: '/internal/usage/plan', capability: 'auth-service.usage.plan.put', issuers: [] },
  { service: 'auth-service', method: 'GET', path: '/internal/usage', capability: 'auth-service.usage.read', issuers: ['metadata-service', 'crm-service', 'finance-service', 'workflow-service', 'chatbot-service'] },
  { service: 'auth-service', method: 'POST', path: '/internal/usage', capability: 'auth-service.usage.write', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/deals/:id/owner', capability: 'crm-service.deals.id.owner.read', issuers: ['notification-service'] },
  { service: 'auth-service', method: 'POST', path: '/internal/workflow-recipients', capability: 'auth-service.workflow-recipients.write', issuers: ['workflow-service'] },
  { service: 'auth-service', method: 'GET', path: '/internal/users/by-role', capability: 'auth-service.users.by-role.read', issuers: ['approval-service'] },
  { service: 'auth-service', method: 'GET', path: '/internal/users/:id/manager', capability: 'auth-service.users.id.manager.read', issuers: ['approval-service'] },
  { service: 'auth-service', method: 'GET', path: '/internal/users/:id/reports', capability: 'auth-service.users.id.reports.read', issuers: [] },
  { service: 'blueprint-service', method: 'POST', path: '/api/v1/blueprints/internal/validate-transition', capability: 'blueprint-service.validate-transition.write', issuers: [] },
  { service: 'cadence-service', method: 'POST', path: '/internal/cadence/auto-enroll', capability: 'cadence-service.cadence.auto-enroll.write', issuers: [] },
  { service: 'cadence-service', method: 'GET', path: '/internal/cadence/executions/:id/eligible', capability: 'cadence-service.cadence.executions.id.eligible.read', issuers: [] },
  { service: 'cadence-service', method: 'POST', path: '/internal/cadence/reply-signal', capability: 'cadence-service.cadence.reply-signal.write', issuers: [] },
  { service: 'comm-service', method: 'POST', path: '/internal/sms/resolve-sender', capability: 'comm-service.sms.resolve-sender.write', issuers: [] },
  { service: 'comm-service', method: 'POST', path: '/internal/outbox/cadence-receipts', capability: 'comm-service.outbox.cadence-receipts.write', issuers: [] },
  { service: 'comm-service', method: 'POST', path: '/internal/outbox/cadence-outcome', capability: 'comm-service.outbox.cadence-outcome.write', issuers: [] },
  { service: 'comm-service', method: 'POST', path: '/internal/outbox/email-broadcast', capability: 'comm-service.outbox.email-broadcast.write', issuers: [] },
  { service: 'comm-service', method: 'POST', path: '/internal/outbox/report-receipts', capability: 'comm-service.outbox.report-receipts.write', issuers: [] },
  { service: 'comm-service', method: 'POST', path: '/internal/outbox/sms-broadcast', capability: 'comm-service.outbox.sms-broadcast.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/contacts/resolve-sender', capability: 'crm-service.contacts.resolve-sender.write', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/contacts/lookup', capability: 'crm-service.contacts.lookup.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/notes/:id', capability: 'crm-service.public.objects.notes.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/notes', capability: 'crm-service.public.objects.notes.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/activities/:id', capability: 'crm-service.public.objects.activities.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/activities', capability: 'crm-service.public.objects.activities.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/leads/:id', capability: 'crm-service.public.objects.leads.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/leads', capability: 'crm-service.public.objects.leads.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/deals/:id', capability: 'crm-service.public.objects.deals.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/deals', capability: 'crm-service.public.objects.deals.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/contacts/:id', capability: 'crm-service.public.objects.contacts.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/contacts', capability: 'crm-service.public.objects.contacts.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/accounts/:id', capability: 'crm-service.public.objects.accounts.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/public/objects/accounts', capability: 'crm-service.public.objects.accounts.read', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/api/v1/internal/workspace-provision/samples/remove', capability: 'crm-service.workspace-provision.samples.remove.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/api/v1/internal/workspace-provision', capability: 'crm-service.workspace-provision.write', issuers: [] },
  { service: 'crm-service', method: 'PATCH', path: '/internal/accounts/:id/owner', capability: 'crm-service.accounts.id.owner.update', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/accounts/:id/desk/billing-check', capability: 'crm-service.accounts.id.desk.billing-check.read', issuers: ['finance-service'] },
  { service: 'crm-service', method: 'GET', path: '/internal/accounts/:id', capability: 'crm-service.accounts.id.read', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/automation/activities', capability: 'crm-service.automation.activities.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/automation/assign', capability: 'crm-service.automation.assign.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/automation/set-field', capability: 'crm-service.automation.set-field.write', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/contacts/:contactId/deals', capability: 'crm-service.contacts.contactId.deals.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/contacts/:id', capability: 'crm-service.contacts.id.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/contacts/by-email', capability: 'crm-service.contacts.by-email.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/finance-timeline/health', capability: 'crm-service.finance-timeline.health.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/finance-timeline/idempotency-backfill-consistency', capability: 'crm-service.finance-timeline.idempotency-backfill-consistency.read', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/finance-timeline/idempotency-backfill-execute', capability: 'crm-service.finance-timeline.idempotency-backfill-execute.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/finance-timeline/idempotency-backfill-plan', capability: 'crm-service.finance-timeline.idempotency-backfill-plan.write', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/finance-timeline/idempotency-readiness', capability: 'crm-service.finance-timeline.idempotency-readiness.read', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/finance-timeline/replay', capability: 'crm-service.finance-timeline.replay.write', issuers: [] },
  { service: 'crm-service', method: 'PATCH', path: '/internal/leads/:id/owner', capability: 'crm-service.leads.id.owner.update', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/meetings/calendar', capability: 'crm-service.meetings.calendar.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/reporting/ledger', capability: 'crm-service.reporting.ledger.read', issuers: ['analytics-service'] },
  { service: 'crm-service', method: 'GET', path: '/internal/reporting/deals/cohort', capability: 'crm-service.reporting.deals.cohort.read', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/reporting/deals', capability: 'crm-service.reporting.deals.read', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/reporting/field-access', capability: 'crm-service.reporting.field-access.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/reporting/query', capability: 'crm-service.reporting.query.write', issuers: [] },
  { service: 'crm-service', method: 'POST', path: '/internal/governance/job', capability: 'crm-service.governance.job.write', issuers: [] },
  { service: 'crm-service', method: 'GET', path: '/internal/reporting/recipient/:objectType/:objectId', capability: 'crm-service.reporting.recipient.objectType.objectId.read', issuers: [] },
  { service: 'data-service', method: 'POST', path: '/internal/recycle', capability: 'data-service.recycle.write', issuers: [] },
  { service: 'document-service', method: 'POST', path: '/internal/documents/html-to-pdf', capability: 'document-service.documents.html-to-pdf.write', issuers: ['finance-service'] },
  { service: 'document-service', method: 'GET', path: '/internal/documents/quotes/:quoteId/pdf', capability: 'document-service.documents.quotes.quoteId.pdf.read', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/revenue/erp/aging', capability: 'finance-service.revenue.erp.aging.write', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/whatsapp/quotes/:id/:step', capability: 'finance-service.whatsapp.quotes.id.step.write', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/whatsapp/quotes/:id', capability: 'finance-service.whatsapp.quotes.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/payments/:id', capability: 'finance-service.public.objects.payments.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/payments', capability: 'finance-service.public.objects.payments.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/invoices/:id', capability: 'finance-service.public.objects.invoices.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/invoices', capability: 'finance-service.public.objects.invoices.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/orders/:id', capability: 'finance-service.public.objects.orders.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/orders', capability: 'finance-service.public.objects.orders.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/quotes/:id', capability: 'finance-service.public.objects.quotes.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/quotes', capability: 'finance-service.public.objects.quotes.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/products/:id', capability: 'finance-service.public.objects.products.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/public/objects/products', capability: 'finance-service.public.objects.products.read', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/revenue/invoices/:id/capture', capability: 'finance-service.revenue.invoices.id.capture.write', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/revenue/quotes/:id/send', capability: 'finance-service.revenue.quotes.id.send.write', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/accounts/:accountId/invoices', capability: 'finance-service.accounts.accountId.invoices.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/accounts/:accountId/orders', capability: 'finance-service.accounts.accountId.orders.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/accounts/:accountId/quotes', capability: 'finance-service.accounts.accountId.quotes.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/cpq/observability', capability: 'finance-service.cpq.observability.read', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/cpq/reconcile-transitions', capability: 'finance-service.cpq.reconcile-transitions.write', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/events/finance', capability: 'finance-service.events.finance.read', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/quotes/:id/accept', capability: 'finance-service.quotes.id.accept.write', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/quotes/:id/decision', capability: 'finance-service.quotes.id.decision.write', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/quotes/:id/mark-viewed', capability: 'finance-service.quotes.id.mark-viewed.write', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/quotes/:id/reject', capability: 'finance-service.quotes.id.reject.write', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/quotes/:id', capability: 'finance-service.quotes.id.read', issuers: [] },
  { service: 'campaign-service', method: 'GET', path: '/internal/campaigns/eligibility/:memberId', capability: 'campaign-service.campaigns.eligibility.memberId.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/quote-delivery/:id', capability: 'finance-service.quote-delivery.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/reporting/ledger', capability: 'finance-service.reporting.ledger.read', issuers: ['analytics-service'] },
  { service: 'finance-service', method: 'GET', path: '/internal/rates/commission-receipts', capability: 'finance-service.rates.commission-receipts.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/rates/currencies', capability: 'finance-service.rates.currencies.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/rates/exchange-rates', capability: 'finance-service.rates.exchange-rates.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/revenue/contracts/:id', capability: 'finance-service.revenue.contracts.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/revenue/invoices/:id', capability: 'finance-service.revenue.invoices.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/revenue/invoices', capability: 'finance-service.revenue.invoices.read', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/revenue/invoices', capability: 'finance-service.revenue.invoices.write', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/revenue/products', capability: 'finance-service.revenue.products.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/revenue/quotes/:id', capability: 'finance-service.revenue.quotes.id.read', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/revenue/quotes', capability: 'finance-service.revenue.quotes.read', issuers: [] },
  { service: 'finance-service', method: 'POST', path: '/internal/revenue/quotes', capability: 'finance-service.revenue.quotes.write', issuers: [] },
  { service: 'finance-service', method: 'GET', path: '/internal/search-source/quotes', capability: 'finance-service.search-source.quotes.read', issuers: [] },
  { service: 'knowledge-service', method: 'GET', path: '/internal/knowledge/articles', capability: 'knowledge-service.knowledge.articles.read', issuers: ['ticket-service'] },
  { service: 'knowledge-service', method: 'GET', path: '/internal/search-source/articles', capability: 'knowledge-service.search-source.articles.read', issuers: [] },
  { service: 'metadata-service', method: 'GET', path: '/internal/public/objects/custom-objects/:apiName/:id', capability: 'metadata-service.public.objects.custom-objects.apiName.id.read', issuers: [] },
  { service: 'metadata-service', method: 'GET', path: '/internal/public/objects/custom-objects/:apiName', capability: 'metadata-service.public.objects.custom-objects.apiName.read', issuers: [] },
  { service: 'metadata-service', method: 'POST', path: '/internal/field-options/resolve', capability: 'metadata-service.field-options.resolve.write', issuers: ['crm-service'] },
  { service: 'crm-service', method: 'POST', path: '/internal/field-keys/validate', capability: 'crm-service.field-keys.validate.write', issuers: ['metadata-service'] },
  { service: 'auth-service', method: 'POST', path: '/internal/setup-audit', capability: 'auth-service.setup-audit.write', issuers: ['data-service','integration-service','metadata-service','crm-service','finance-service','comm-service'] },
  { service: 'metadata-service', method: 'POST', path: '/internal/codes/:entityType/register', capability: 'metadata-service.codes.entityType.register.write', issuers: ['crm-service', 'finance-service', 'ticket-service', 'campaign-service', 'billing-service', 'workflow-service'] },
  { service: 'metadata-service', method: 'POST', path: '/internal/codes/:entityType/reconcile', capability: 'metadata-service.codes.entityType.reconcile.write', issuers: ['crm-service', 'finance-service', 'ticket-service', 'campaign-service', 'billing-service', 'workflow-service'] },
  { service: 'metadata-service', method: 'POST', path: '/internal/codes/:entityType/allocate', capability: 'metadata-service.codes.entityType.allocate.write', issuers: ['crm-service'] },
  { service: 'storage-service', method: 'POST', path: '/internal/files/upload', capability: 'storage-service.files.upload.write', issuers: [] },
  { service: 'territory-service', method: 'POST', path: '/internal/territories/assign-lead', capability: 'territory-service.territories.assign-lead.write', issuers: [] },
  { service: 'territory-service', method: 'POST', path: '/internal/territories/assign', capability: 'territory-service.territories.assign.write', issuers: ['crm-service'] },
  { service: 'ticket-service', method: 'GET', path: '/internal/public/objects/tickets/:id', capability: 'ticket-service.public.objects.tickets.id.read', issuers: [] },
  { service: 'ticket-service', method: 'GET', path: '/internal/public/objects/tickets', capability: 'ticket-service.public.objects.tickets.read', issuers: [] },
  { service: 'ticket-service', method: 'GET', path: '/internal/accounts/:accountId/tickets', capability: 'ticket-service.accounts.accountId.tickets.read', issuers: [] },
  { service: 'ticket-service', method: 'POST', path: '/internal/accounts/:accountId/tickets', capability: 'ticket-service.accounts.accountId.tickets.write', issuers: [] },
];

/**
 * Reduce a path to the part the table describes: everything from the first
 * `/internal/` segment. A registered pattern (`/internal/accounts/:id`) and a
 * request path (`/api/v1/internal/accounts/acc_1`) then compare directly, and a
 * service that mounts its internal routes under a different prefix needs no
 * second table.
 */
export function normalizeMeshPath(path: string): string {
  const pathOnly = path.split('?')[0] ?? path;
  const at = pathOnly.indexOf('/internal/');
  if (at >= 0) return pathOnly.slice(at);
  return pathOnly.endsWith('/internal') ? '/internal/' : pathOnly;
}

function segmentsMatch(pattern: readonly string[], actual: readonly string[]): boolean {
  if (pattern.length !== actual.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i]!;
    if (expected.startsWith(':')) continue;
    if (expected !== actual[i]) return false;
  }
  return true;
}

/**
 * The entry for a route at a service, or undefined.
 *
 * Undefined is a refusal at the caller of this function, never a pass: a route
 * with no entry is a route nobody has decided about.
 */
export function resolveMeshCapability(input: {
  service: string;
  method: string;
  path: string;
}): MeshCapabilityEntry | undefined {
  const actual = normalizeMeshPath(input.path).split('/').filter(Boolean);
  const method = input.method.toUpperCase();
  return MESH_CAPABILITY_POLICY.find((entry) => {
    if (entry.service !== input.service) return false;
    if (entry.method !== method) return false;
    return segmentsMatch(normalizeMeshPath(entry.path).split('/').filter(Boolean), actual);
  });
}
