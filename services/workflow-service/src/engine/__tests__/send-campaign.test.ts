import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSendCampaignNode } from '../nodes/send-campaign.node.js';
import { executeJourneyStep } from '../journey-steps.js';
import type { ExecutionContext } from '../types.js';

/**
 * The marketing action a journey step runs.
 *
 * The point of these checks is that a journey step cannot pretend: it either
 * records a real send at campaign-service and reports it, or it throws and the
 * enrollment is marked FAILED. There is no path where the step says "sent" while
 * nothing was recorded.
 */

const originalFetch = global.fetch;

function context(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    tenantId: 't1',
    executionId: 'exec_1',
    workflowId: 'journey_1',
    triggerPayload: { id: 'c1', entityType: 'CONTACT', email: 'ada@acme.com' },
    ...overrides,
  } as ExecutionContext;
}

beforeEach(() => {
  process.env.CAMPAIGN_SERVICE_URL = 'http://campaign:3025';
  process.env.INTERNAL_SERVICE_TOKEN = 'internal-token';
});

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('SEND_CAMPAIGN node', () => {
  it('records the send at campaign-service and reports the member it created', async () => {
    const calls: Array<{ url: string; init: any }> = [];
    global.fetch = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ success: true, data: { memberId: 'cm_1', alreadyMember: false } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;

    const result = await handleSendCampaignNode(
      { id: 's1', type: 'SEND_CAMPAIGN', config: { campaignId: 'camp_1' } },
      context()
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://campaign:3025/api/v1/internal/campaigns/camp_1/engage');
    expect(calls[0].init.headers['x-internal-token']).toBe('internal-token');
    const body = JSON.parse(calls[0].init.body);
    expect(body).toMatchObject({ tenantId: 't1', entityId: 'c1', entityType: 'CONTACT', email: 'ada@acme.com' });
    expect(result.output).toMatchObject({ campaignId: 'camp_1', delivered: true, memberId: 'cm_1' });
  });

  it('takes the campaign from a field on the record when configured that way', async () => {
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ data: { memberId: 'cm_2' } }), { status: 200 });
    }) as any;

    await handleSendCampaignNode(
      { id: 's1', type: 'SEND_CAMPAIGN', config: { campaignIdField: 'campaignId' } },
      context({ triggerPayload: { id: 'c9', campaignId: 'camp_9' } })
    );
    expect(calls[0]).toContain('/campaigns/camp_9/engage');
  });

  it('does not call out during a dry run', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    const result = await handleSendCampaignNode(
      { id: 's1', type: 'SEND_CAMPAIGN', config: { campaignId: 'camp_1' } },
      context({ simulate: true })
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.output).toMatchObject({ simulated: true, delivered: false });
  });

  it('fails the step when campaign-service refuses, instead of reporting a send', async () => {
    global.fetch = vi.fn(async () => new Response('nope', { status: 503 })) as any;
    await expect(
      handleSendCampaignNode({ id: 's1', type: 'SEND_CAMPAIGN', config: { campaignId: 'camp_1' } }, context())
    ).rejects.toThrow(/refused the send \(503\)/);
  });

  it('fails a step that has no campaign configured', async () => {
    global.fetch = vi.fn() as any;
    await expect(
      handleSendCampaignNode({ id: 's1', type: 'SEND_CAMPAIGN', config: {} }, context())
    ).rejects.toThrow(/needs a campaignId/);
  });

  it('runs as a journey ACTION step and advances to the next step', async () => {
    global.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: { memberId: 'cm_3' } }), { status: 200 })
    ) as any;

    const result = await executeJourneyStep(
      { id: 's1', type: 'ACTION', config: { action: 'send_campaign', campaignId: 'camp_1' }, nextStepId: 's2' } as any,
      { id: 'c1' },
      context()
    );

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(result.nextStepId).toBe('s2');
    expect(result.output).toMatchObject({ delivered: true, memberId: 'cm_3' });
  });

  it('leaves the enrollment to fail when the campaign send fails mid-journey', async () => {
    global.fetch = vi.fn(async () => new Response('down', { status: 500 })) as any;
    await expect(
      executeJourneyStep(
        { id: 's1', type: 'ACTION', config: { action: 'send_campaign', campaignId: 'camp_1' }, nextStepId: 's2' } as any,
        { id: 'c1' },
        context()
      )
    ).rejects.toThrow(/campaign-service refused/);
  });
});
