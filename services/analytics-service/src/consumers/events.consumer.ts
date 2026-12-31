import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { ClickHouseClient } from '@clickhouse/client';
import type { NexusKafkaEvent } from '@nexus/shared-types';
import {
  DealsSummaryProjection,
  ActivitiesSummaryProjection,
  PipelineVelocityProjection,
  QuotesSummaryProjection,
  InvoicesSummaryProjection,
  ContractsSummaryProjection,
} from '../projections/index.js';
import { ratesService } from '../services/rates.service.js';
import { contactSnapshotPayload, orderSnapshotPayload, quoteSnapshotPayload, snapshot } from '../services/ledger-reconciliation.js';
import { chDateTime } from '../lib/ch-datetime.js';

export async function startAnalyticsConsumer(client: ClickHouseClient): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('analytics-service.events');
  const dealsProjection = new DealsSummaryProjection(client);
  const activitiesProjection = new ActivitiesSummaryProjection(client);
  const velocityProjection = new PipelineVelocityProjection(client);
  const quotesProjection = new QuotesSummaryProjection(client);
  const invoicesProjection = new InvoicesSummaryProjection(client);
  const contractsProjection = new ContractsSummaryProjection(client);

  function asObj(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  }

  /**
   * The deal id a `deal.*` event carries.
   *
   * crm-service publishes the same fact in two shapes, and both reach this
   * consumer:
   *   - the typed envelope published directly by deals.service
   *     (`dealId`, plus `id` for back-compat), and
   *   - the raw Deal row written through the outbox and relayed by
   *     outbox-relay, which has `id` and no `dealId` at all.
   *
   * Reading only `p.dealId` therefore wrote `deal_id = ''` for every outbox copy:
   * a phantom row that matched no deal in any report, while the real deal looked
   * like it had never been created. Both shapes carry the primary key, so read
   * it from either.
   */
  function dealIdFrom(payload: Record<string, unknown>): string | null {
    const candidate = payload.dealId ?? payload.id;
    if (typeof candidate !== 'string') return null;
    const id = candidate.trim();
    return id.length > 0 ? id : null;
  }

  /**
   * The deal id, or a refusal.
   *
   * Resolving the id from the payload shape is the fix; this is the backstop, so
   * that no future producer shape can silently write an empty `deal_id` again.
   * Throwing (rather than skipping quietly) is deliberate: the consumer retries a
   * few times and then dead-letters the event, so an unreadable `deal.created`
   * stays visible and replayable instead of being dropped — a lost creation event
   * is unrecoverable revenue history.
   */
  function requireDealId(event: NexusKafkaEvent): string {
    const dealId = dealIdFrom(asObj(event.payload));
    if (dealId) return dealId;
    throw new Error(
      `analytics: refusing ${event.type} (event ${event.eventId ?? 'unknown'}) — payload carries no deal id ` +
        '(`dealId` or `id`). Writing deal_events with an empty deal_id creates a phantom deal that no report can ' +
        'attribute. Left unacknowledged so it retries and then dead-letters for inspection.'
    );
  }

  /**
   * Convert an amount into the tenant base currency and stamp base_amount /
   * base_currency onto the event payload so downstream projections reuse the
   * exact same converted value. Fully guarded by ratesService (never throws).
   */
  async function attachBaseAmount(
    event: NexusKafkaEvent,
    amountKey: 'amount' | 'total'
  ): Promise<{ baseAmount: number; baseCurrency: string; currency: string }> {
    const p = asObj(event.payload);
    const rawAmount = Number(p[amountKey] ?? p.amount ?? p.total ?? 0);
    const currency = String(p.currency ?? 'USD');
    const { baseAmount, baseCurrency } = await ratesService.convertToBase(
      event.tenantId,
      rawAmount,
      currency
    );
    // Stamp onto the payload so projections read the already-converted value.
    p.base_amount = baseAmount;
    p.base_currency = baseCurrency;
    return { baseAmount, baseCurrency, currency };
  }

  function normalizeCloseDate(value: unknown): string {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(0, 10);
    }
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      const day = trimmed.slice(0, 10);
      const date = new Date(day);
      return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? day : '';
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
  }

  function parseExplicitProbability(
    payload: Record<string, unknown>
  ): { probability: number; probabilitySet: 0 | 1 } {
    for (const candidate of [payload.stageProbability, payload.probability]) {
      if (candidate === null || candidate === undefined || candidate === '') continue;
      const n = Number(candidate);
      if (Number.isFinite(n)) {
        return { probability: Math.max(0, Math.min(100, n)), probabilitySet: 1 };
      }
    }
    return { probability: 0, probabilitySet: 0 };
  }

  function dealVersion(payload: Record<string, unknown>): number {
    const version = Number(payload.dealVersion ?? payload.version);
    return Number.isSafeInteger(version) && version > 0 ? version : 0;
  }

  const projectDealSnapshot = async (event: NexusKafkaEvent) => {
    const p = asObj(event.payload);
    const dealId = requireDealId(event);
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'amount');
    const { probability, probabilitySet } = parseExplicitProbability(p);
    await client.insert({
      table: 'deal_events',
      values: [{
        tenant_id: event.tenantId,
        deal_id: dealId,
        deal_version: dealVersion(p),
        status: String(p.status ?? ''),
        owner_id: String(p.ownerId ?? ''),
        account_id: String(p.accountId ?? ''),
        pipeline_id: String(p.pipelineId ?? ''),
        stage_id: String(p.stageId ?? p.newStageId ?? ''),
        event_type: event.type,
        amount: Number(p.amount ?? 0),
        amount_set: p.amount != null ? 1 : 0,
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        probability,
        probability_set: probabilitySet,
        forecast_category: String(p.forecastCategory ?? ''),
        expected_close_date: normalizeCloseDate(p.expectedCloseDate),
        expected_close_date_set: p.expectedCloseDate !== undefined ? 1 : 0,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    if (event.type === 'deal.created') await dealsProjection.project(event);
  };
  consumer.on('deal.created', projectDealSnapshot);
  consumer.on('deal.updated', projectDealSnapshot);
  consumer.on('deal.archived', projectDealSnapshot);
  consumer.on('deal.deleted', projectDealSnapshot);
  consumer.on('deal.restored', projectDealSnapshot);

  consumer.on('deal.stage_changed', async (event) => {
    const p = asObj(event.payload);
    const dealId = requireDealId(event);
    // Event amounts stay zero on transitions. The stage summary, however,
    // needs the actual converted amount rather than a raw 1:1 fallback.
    const { baseCurrency } = await attachBaseAmount(event, 'amount');
    const { probability, probabilitySet } = parseExplicitProbability(p);
    await client.insert({
      table: 'deal_events',
      values: [{
        tenant_id: event.tenantId,
        deal_id: dealId,
        deal_version: dealVersion(p),
        status: String(p.status ?? ''),
        owner_id: String(p.ownerId ?? ''),
        // Was hardcoded '' — presumably written to match a publisher that did not
        // send it. crm-service now includes accountId/currency on this event, and a
        // blank account_id here silently dropped every stage-change row out of any
        // report joined to accounts (they matched no account, so they landed under
        // a blank industry).
        account_id: String(p.accountId ?? ''),
        pipeline_id: String(p.pipelineId ?? ''),
        stage_id: String(p.stageId ?? p.newStageId ?? ''),
        event_type: event.type,
        // amount stays 0 DELIBERATELY. deal_events is append-only and the `deals`
        // dataset has no baseWhere, so an unfiltered sum(amount) spans every event
        // type for a deal. Carrying the amount here would inflate every existing
        // report that doesn't filter on event_type. A stage change moves a deal; it
        // does not add value. Group by event_type to measure per-stage value.
        amount: 0,
        currency: String(p.currency ?? 'USD'),
        base_amount: 0,
        base_currency: baseCurrency,
        probability,
        probability_set: probabilitySet,
        forecast_category: String(p.forecastCategory ?? ''),
        expected_close_date: normalizeCloseDate(p.expectedCloseDate),
        expected_close_date_set: p.expectedCloseDate !== undefined ? 1 : 0,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await dealsProjection.project(event);
    await velocityProjection.project(event);
  });

  consumer.on('deal.won', async (event) => {
    const p = asObj(event.payload);
    const dealId = requireDealId(event);
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'amount');
    await client.insert({
      table: 'deal_events',
      values: [{
        tenant_id: event.tenantId,
        deal_id: dealId,
        deal_version: dealVersion(p),
        status: String(p.status ?? ''),
        owner_id: String(p.ownerId ?? ''),
        account_id: String(p.accountId ?? ''),
        pipeline_id: '',
        stage_id: '',
        event_type: event.type,
        amount: Number(p.amount ?? 0),
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        probability: 100,
        probability_set: 1,
        forecast_category: String(p.forecastCategory ?? 'CLOSED'),
        expected_close_date: normalizeCloseDate(p.expectedCloseDate ?? p.actualCloseDate),
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await dealsProjection.project(event);
  });

  consumer.on('deal.lost', async (event) => {
    const p = asObj(event.payload);
    const dealId = requireDealId(event);
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'amount');
    await client.insert({
      table: 'deal_events',
      values: [{
        tenant_id: event.tenantId,
        deal_id: dealId,
        deal_version: dealVersion(p),
        status: String(p.status ?? ''),
        owner_id: String(p.ownerId ?? ''),
        account_id: String(p.accountId ?? ''),
        pipeline_id: '',
        stage_id: '',
        event_type: event.type,
        amount: Number(p.amount ?? 0),
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        probability: 0,
        probability_set: 1,
        forecast_category: String(p.forecastCategory ?? 'CLOSED'),
        expected_close_date: normalizeCloseDate(p.expectedCloseDate ?? p.actualCloseDate),
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await dealsProjection.project(event);
  });

  consumer.on('deal.reopened', async (event) => {
    const p = asObj(event.payload);
    const dealId = requireDealId(event);
    const { probability, probabilitySet } = parseExplicitProbability(p);
    await client.insert({
      table: 'deal_events',
      values: [{
        tenant_id: event.tenantId,
        deal_id: dealId,
        deal_version: dealVersion(p),
        status: String(p.status ?? 'OPEN'),
        owner_id: String(p.ownerId ?? ''),
        account_id: String(p.accountId ?? ''),
        pipeline_id: String(p.pipelineId ?? ''),
        stage_id: String(p.stageId ?? ''),
        event_type: event.type,
        // Keep amount=0 so unfiltered sum(amount) is never inflated; forecast
        // resolves the latest monetary snapshot, including explicit zero.
        amount: 0,
        currency: String(p.currency ?? 'USD'),
        base_amount: 0,
        base_currency: String(p.currency ?? 'USD'),
        probability,
        probability_set: probabilitySet,
        forecast_category: String(p.forecastCategory ?? 'PIPELINE'),
        expected_close_date: normalizeCloseDate(p.expectedCloseDate),
        expected_close_date_set: p.expectedCloseDate !== undefined ? 1 : 0,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await dealsProjection.project(event);
  });

  consumer.on('activity.created', async (event) => {
    const p = asObj(event.payload);
    await client.insert({
      table: 'activity_events',
      values: [{
        tenant_id: event.tenantId,
        activity_id: String(p.activityId ?? ''),
        owner_id: String(p.ownerId ?? ''),
        deal_id: String(p.dealId ?? ''),
        activity_type: String(p.type ?? ''),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await activitiesProjection.project(event);
  });

  consumer.on('activity.completed', async (event) => {
    const p = asObj(event.payload);
    await client.insert({
      table: 'activity_events',
      values: [{
        tenant_id: event.tenantId,
        activity_id: String(p.activityId ?? ''),
        owner_id: String(p.ownerId ?? ''),
        deal_id: String(p.dealId ?? ''),
        activity_type: String(p.type ?? ''),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await activitiesProjection.project(event);
  });

  consumer.on('reporting.contact_snapshot', async event => {
    const row = contactSnapshotPayload.parse(event.payload);
    if (event.source !== 'crm-service' || row.tenantId !== event.tenantId || Date.parse(row.updatedAt) <= 0) {
      throw new Error('Invalid CRM contact snapshot');
    }
    await client.insert({
      table: 'contact_events', format: 'JSONEachRow',
      values: [{ ...snapshot(event.tenantId, row), ledger_us: row.writtenUs }],
    });
  });

  consumer.on('reporting.order_snapshot', async event => {
    const row = orderSnapshotPayload.parse(event.payload);
    if (event.source !== 'finance-service' || row.tenantId !== event.tenantId || Date.parse(row.updatedAt) <= 0) {
      throw new Error('Invalid Finance order snapshot');
    }
    const fx = await ratesService.getConverter(event.tenantId);
    await client.insert({
      table: 'order_events', format: 'JSONEachRow',
      values: [{ ...snapshot(event.tenantId, row, fx), ledger_us: row.writtenUs }],
    });
  });

  consumer.on('reporting.quote_snapshot', async event => {
    const row = quoteSnapshotPayload.parse(event.payload);
    if (event.source !== 'finance-service' || row.tenantId !== event.tenantId || Date.parse(row.updatedAt) <= 0) {
      throw new Error('Invalid Finance quote snapshot');
    }
    const fx = await ratesService.getConverter(event.tenantId);
    await client.insert({
      table: 'quote_events', format: 'JSONEachRow',
      values: [{ ...snapshot(event.tenantId, row, fx), ledger_us: row.writtenUs,
        ...(row.archived && { event_type: 'quote.archived_snapshot' }) }],
    });
  });

  const projectQuoteEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    // Creation can already be pending approval. Leave an unknown state empty
    // so a register comparison can supply it without guessing a decision.
    const status = typeof p.status === 'string' && p.status ? p.status :
      event.type === 'quote.accepted' ? 'ACCEPTED' : event.type === 'quote.rejected' ? 'REJECTED' :
        event.type === 'quote.sent' ? 'SENT' : '';
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'total');
    await client.insert({
      table: 'quote_events',
      values: [{
        tenant_id: event.tenantId,
        quote_id: String(p.quoteId ?? p.id ?? ''),
        status,
        deal_id: String(p.dealId ?? ''),
        account_id: String(p.accountId ?? ''),
        event_type: event.type,
        total: Number(p.total ?? 0),
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await quotesProjection.project(event);
  };

  consumer.on('quote.created', projectQuoteEvent);
  // Quotes converted from an RFQ announce themselves as `quote.created_from_rfq`,
  // never as `quote.created`. Since the commercial rules require a quote to
  // originate from an RFQ, omitting this left quote creation uncounted entirely.
  consumer.on('quote.created_from_rfq', projectQuoteEvent);
  consumer.on('quote.sent', projectQuoteEvent);
  consumer.on('quote.accepted', projectQuoteEvent);
  consumer.on('quote.rejected', projectQuoteEvent);

  const projectInvoiceEvent = (status: string) => async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    // invoice.paid may carry `amount` instead of `total`; normalize before converting.
    const rawTotal = Number(p.amount ?? p.total ?? 0);
    p.total = rawTotal;
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'total');
    await client.insert({
      table: 'invoice_events',
      values: [{
        tenant_id: event.tenantId,
        invoice_id: String(p.invoiceId ?? p.id ?? ''),
        account_id: String(p.accountId ?? ''),
        event_type: event.type,
        total: rawTotal,
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        status,
        occurred_at: chDateTime(status === 'SENT' ? p.sentAt ?? event.timestamp : event.timestamp),
      }],
      format: 'JSONEachRow',
    });
    await invoicesProjection.project(event);
  };

  consumer.on('invoice.created', projectInvoiceEvent('DRAFT'));
  consumer.on('invoice.sent', projectInvoiceEvent('SENT'));
  consumer.on('invoice.paid', projectInvoiceEvent('PAID'));

  consumer.on('contract.created', async (event) => {
    await contractsProjection.project(event);
  });

  consumer.on('contract.signed', async (event) => {
    await contractsProjection.project(event);
  });

  consumer.on('contract.terminated', async (event) => {
    await contractsProjection.project(event);
  });

  // ── Leads (nexus.crm.leads) ────────────────────────────────────────────────
  // NexusKafkaEvent currently models only lead.created among the lead events.
  type LeadEnvelope = Pick<NexusKafkaEvent, 'tenantId' | 'timestamp'> & { type: string; payload: unknown };
  const projectLeadEvent = async (event: LeadEnvelope): Promise<void> => {
    const p = asObj(event.payload);
    // Legacy conversion envelopes only carried links and owner. Leave missing
    // attributes empty so the report can retain the last non-empty values.
    const status = event.type === 'lead.converted' ? 'CONVERTED'
      : event.type === 'lead.qualified' ? 'QUALIFIED'
      : event.type === 'lead.unqualified' ? 'UNQUALIFIED'
      : String(p.status || p.to || '').trim();
    await client.insert({
      table: 'lead_events',
      values: [{
        tenant_id: event.tenantId,
        lead_id: String(p.leadId ?? p.id ?? ''),
        owner_id: String(p.ownerId ?? '').trim(),
        status,
        source: String(p.source ?? '').trim(),
        company: String(p.company ?? ''),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('lead.created', projectLeadEvent);
  consumer.on('lead.captured', projectLeadEvent);
  consumer.on('lead.assigned', projectLeadEvent);
  consumer.on('lead.updated', projectLeadEvent);
  consumer.on('lead.qualified', projectLeadEvent);
  consumer.on('lead.unqualified', projectLeadEvent);
  consumer.on('lead.converted', projectLeadEvent);
  consumer.on('lead.archived', projectLeadEvent);
  consumer.on('lead.restored', projectLeadEvent);
  consumer.on('record.reassigned', async (event) => {
    const p = asObj(event.payload);
    if (p.module === 'lead' && p.recordId && p.newOwnerId) {
      await projectLeadEvent({ ...event, payload: { leadId: p.recordId, ownerId: p.newOwnerId } });
    }
  });

  // ── Contacts (nexus.crm.contacts) — raw event stream ───────────────────────
  const projectContactRawEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    await client.insert({
      table: 'contact_events',
      values: [{
        tenant_id: event.tenantId,
        contact_id: String(p.contactId ?? p.id ?? ''),
        account_id: String(p.accountId ?? ''),
        owner_id: String(p.ownerId ?? ''),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  // Keep activity separate from the complete, source-versioned register.
  consumer.on('contact.created', projectContactRawEvent);
  consumer.on('contact.updated', projectContactRawEvent);
  consumer.on('contact.deleted', projectContactRawEvent);

  // ── Accounts (nexus.crm.accounts) ──────────────────────────────────────────
  const projectAccountEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    await client.insert({
      table: 'account_events',
      values: [{
        tenant_id: event.tenantId,
        account_id: String(p.accountId ?? p.id ?? ''),
        owner_id: String(p.ownerId ?? ''),
        name: String(p.name ?? ''),
        industry: String(p.industry ?? ''),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('account.created', projectAccountEvent);
  consumer.on('account.updated', projectAccountEvent);
  consumer.on('account.archived', projectAccountEvent);

  // ── Orders (nexus.finance.quotes topic) ────────────────────────────────────
  const projectOrderEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    // Historic schedule-only and cancellation notices have no financial
    // values. They cannot safely become a zero-valued USD movement.
    if (p.total == null || !p.currency || !p.accountId || !(p.orderId ?? p.id)) return;
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'total');
    await client.insert({
      table: 'order_events',
      values: [{
        tenant_id: event.tenantId,
        order_id: String(p.orderId ?? p.id ?? ''),
        account_id: String(p.accountId ?? ''),
        deal_id: String(p.dealId ?? ''),
        quote_id: String(p.quoteId ?? ''),
        event_type: event.type,
        status: String(p.status ?? (String(event.type) === 'quote.converted_to_order' ? 'CONFIRMED' : '')),
        total: String(p.total),
        currency: String(p.currency),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('order.created', projectOrderEvent);
  // Orders born from a quote conversion are emitted as `quote.converted_to_order`
  // (finance commercial-records use-case), not `order.created` — subscribe it so
  // the order_events read-model captures quote-originated orders.
  consumer.on('quote.converted_to_order', projectOrderEvent);
  consumer.on('order.updated', projectOrderEvent);
  consumer.on('order.cancelled', projectOrderEvent);
  consumer.on('order.fulfillment.progressed', projectOrderEvent);

  // ── Tickets (nexus.ticket.events) ──────────────────────────────────────────
  // Best-effort status inference from the event type (payloads carry different
  // shapes per transition). Counts by event_type stay honest regardless.
  const ticketStatusFor = (event: NexusKafkaEvent, p: Record<string, unknown>): string => {
    if (p.to !== undefined && p.to !== null) return String(p.to);
    switch (event.type as string) {
      case 'ticket.created':
        return 'OPEN';
      case 'ticket.resolved':
        return 'RESOLVED';
      case 'ticket.closed':
        return 'CLOSED';
      case 'ticket.reopened':
        return 'OPEN';
      default:
        return String(p.status ?? '');
    }
  };
  const projectTicketEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    await client.insert({
      table: 'ticket_events',
      values: [{
        tenant_id: event.tenantId,
        ticket_id: String(p.ticketId ?? p.id ?? ''),
        number: String(p.number ?? ''),
        priority: String(p.priority ?? ''),
        status: ticketStatusFor(event, p),
        assignee_id: String(p.assigneeId ?? ''),
        account_id: String(p.accountId ?? ''),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('ticket.created', projectTicketEvent);
  consumer.on('ticket.updated', projectTicketEvent);
  consumer.on('ticket.assigned', projectTicketEvent);
  consumer.on('ticket.status_changed', projectTicketEvent);
  consumer.on('ticket.resolved', projectTicketEvent);
  consumer.on('ticket.closed', projectTicketEvent);
  consumer.on('ticket.reopened', projectTicketEvent);

  // ── Campaigns (nexus.analytics.events topic) ───────────────────────────────
  const projectCampaignEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    await client.insert({
      table: 'campaign_events',
      values: [{
        tenant_id: event.tenantId,
        campaign_id: String(p.campaignId ?? p.id ?? ''),
        name: String(p.name ?? ''),
        type: String(p.type ?? ''),
        status: String(p.to ?? p.status ?? ''),
        owner_id: String(p.ownerId ?? ''),
        budget: Number(p.budget ?? 0),
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('campaign.created', projectCampaignEvent);
  consumer.on('campaign.updated', projectCampaignEvent);
  consumer.on('campaign.status_changed', projectCampaignEvent);
  consumer.on('campaign.launched', projectCampaignEvent);

  // ── Subscriptions (nexus.finance.contracts topic) ──────────────────────────
  const projectSubscriptionEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    const mrr = Number(p.mrr ?? 0);
    // Convert MRR to base currency (attachBaseAmount reads `total`).
    p.total = mrr;
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'total');
    await client.insert({
      table: 'subscription_events',
      values: [{
        tenant_id: event.tenantId,
        subscription_id: String(p.subscriptionId ?? p.id ?? ''),
        account_id: String(p.accountId ?? ''),
        product_id: String(p.productId ?? ''),
        plan_name: String(p.planName ?? ''),
        status: String(p.status ?? ''),
        mrr,
        arr: Number(p.arr ?? 0),
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('subscription.created', projectSubscriptionEvent);
  consumer.on('subscription.cancelled', projectSubscriptionEvent);
  // The rest of the lifecycle billing-service actually emits (all on PAYMENTS).
  // The projection keys off `event_type`, so these need no special handling —
  // without them the subscription read-model only ever saw births and deaths,
  // and no renewal, activation, or dunning signal in between.
  consumer.on('subscription.activated', projectSubscriptionEvent);
  consumer.on('subscription.renewed', projectSubscriptionEvent);
  consumer.on('subscription.past_due', projectSubscriptionEvent);
  consumer.on('subscription.dunning', projectSubscriptionEvent);
  consumer.on('subscription.payment_retry', projectSubscriptionEvent);

  // ── Commissions (nexus.finance.commissions topic) ──────────────────────────
  const projectCommissionEvent = async (event: NexusKafkaEvent): Promise<void> => {
    const p = asObj(event.payload);
    const amount = Number(p.finalAmount ?? p.amount ?? 0);
    p.total = amount;
    const { baseAmount, baseCurrency } = await attachBaseAmount(event, 'total');
    await client.insert({
      table: 'commission_events',
      values: [{
        tenant_id: event.tenantId,
        commission_id: String(p.commissionId ?? p.id ?? ''),
        user_id: String(p.userId ?? ''),
        deal_id: String(p.dealId ?? ''),
        status: String(p.status ?? event.type.replace('commission.', '')),
        amount,
        currency: String(p.currency ?? 'USD'),
        base_amount: baseAmount,
        base_currency: baseCurrency,
        event_type: event.type,
        occurred_at: chDateTime(event.timestamp),
      }],
      format: 'JSONEachRow',
    });
  };
  consumer.on('commission.calculated', projectCommissionEvent);
  consumer.on('commission.approved', projectCommissionEvent);
  consumer.on('commission.clawback', projectCommissionEvent);

  await consumer.subscribe([
    TOPICS.DEALS,
    TOPICS.ACTIVITIES,
    TOPICS.QUOTES,
    TOPICS.CONTACTS,
    TOPICS.INVOICES,
    // `invoice.paid` is published to PAYMENTS, not INVOICES. Without this topic
    // the handler above is unreachable and collected cash — the one number the
    // whole finance read-model exists to report — never lands.
    TOPICS.PAYMENTS,
    TOPICS.CONTRACTS,
    TOPICS.LEADS,
    TOPICS.ACCOUNTS,
    TOPICS.COMMISSIONS,
    TOPICS.ANALYTICS,
    'nexus.ticket.events',
  ]);
  await consumer.start();
  return consumer;
}
