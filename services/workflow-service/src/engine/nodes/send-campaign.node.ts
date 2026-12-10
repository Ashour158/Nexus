import type { ExecutionContext, NodeResult, WorkflowNode } from '../types.js';

/**
 * SEND_CAMPAIGN — the marketing action a journey or a rule runs.
 *
 * It asks campaign-service to record that a person was reached by a campaign
 * (`POST /api/v1/internal/campaigns/:id/engage`). campaign-service owns the
 * campaign, the member row and the engagement event; this node owns nothing but
 * the call, so a journey step cannot invent a send that the campaign does not
 * record, and the campaign's own deduplication applies.
 *
 * Config: { campaignId?, campaignIdField? } — a fixed campaign, or the name of a
 * field on the trigger payload that carries it (so one journey can serve a
 * campaign chosen per record).
 */
export async function handleSendCampaignNode(
  node: WorkflowNode,
  context: ExecutionContext
): Promise<NodeResult> {
  const cfg = (node.config ?? {}) as { campaignId?: string; campaignIdField?: string };
  const campaignId = cfg.campaignIdField
    ? String(context.triggerPayload[cfg.campaignIdField] ?? '')
    : String(cfg.campaignId ?? '');

  if (!campaignId) {
    // A marketing step with no campaign is a configuration error, not a no-op:
    // say so rather than reporting a send that never happened.
    throw new Error('SEND_CAMPAIGN needs a campaignId or a campaignIdField that is set on the record');
  }

  if (context.simulate) {
    return { output: { simulated: true, campaignId, delivered: false } };
  }

  const base = process.env.CAMPAIGN_SERVICE_URL;
  if (!base) {
    throw new Error('CAMPAIGN_SERVICE_URL is not set; cannot send a campaign');
  }

  const entityId = String(
    context.triggerPayload.contactId ?? context.triggerPayload.entityId ?? context.triggerPayload.id ?? ''
  );
  if (!entityId) {
    throw new Error('SEND_CAMPAIGN needs the person on the record (contactId or id)');
  }

  const response = await fetch(
    `${base.replace(/\/$/, '')}/api/v1/internal/campaigns/${encodeURIComponent(campaignId)}/engage`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
      },
      body: JSON.stringify({
        tenantId: context.tenantId,
        entityId,
        entityType: String(context.triggerPayload.entityType ?? 'CONTACT'),
        email: context.triggerPayload.email ?? undefined,
        journeyId: context.workflowId,
        executionId: context.executionId,
      }),
    }
  );

  if (!response.ok) {
    // A failed send must fail the step, so the enrollment is marked FAILED with
    // the reason instead of walking on as if the person had been reached.
    throw new Error(`campaign-service refused the send (${response.status})`);
  }

  const body: any = await response.json().catch(() => ({}));
  return {
    output: {
      campaignId,
      delivered: true,
      memberId: body?.data?.memberId ?? null,
      alreadyMember: body?.data?.alreadyMember ?? false,
    },
  };
}
