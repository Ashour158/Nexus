import { describe, expect, it } from 'vitest';
import { redactPii, restorePii } from '../pii-redaction.js';
import {
  VpcOnlyAiViolationError,
  callSovereignLlm,
  isPrivateVpcEndpoint,
} from '../gateway.js';
import { evaluateAutonomyDecision } from '../autonomy.js';
import { runGroundedAgent } from '../grounded-agents.js';

describe('PII Redaction Proxy', () => {
  it('redacts emails, MENA phones, IBANs, and Saudi TRNs and round-trips cleanly', () => {
    const original =
      'Send quote to ahmed@almajd.sa (+966501234567), VAT TRN 310122393500003, IBAN SA0380000000608010167519.';
    const { redactedText, tokenMap, redactedCount } = redactPii(original);

    expect(redactedCount).toBe(4);
    expect(redactedText).not.toContain('ahmed@almajd.sa');
    expect(redactedText).not.toContain('+966501234567');
    expect(redactedText).not.toContain('310122393500003');
    expect(redactedText).not.toContain('SA0380000000608010167519');
    expect(restorePii(redactedText, tokenMap)).toBe(original);
  });
});

describe('VPC-First Sovereign AI Gateway', () => {
  it('distinguishes private VPC/Docker endpoints from public internet hosts', () => {
    expect(isPrivateVpcEndpoint('http://vllm:8000/v1')).toBe(true);
    expect(isPrivateVpcEndpoint('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isPrivateVpcEndpoint('http://10.0.12.5:8000/v1')).toBe(true);
    expect(isPrivateVpcEndpoint('https://llm.nexus.internal/v1')).toBe(true);

    expect(isPrivateVpcEndpoint('https://api.openai.com/v1')).toBe(false);
    expect(isPrivateVpcEndpoint('https://api.anthropic.com/v1')).toBe(false);
  });

  it('refuses outbound inference to public hosts when vpcOnlyAi is enabled', async () => {
    await expect(
      callSovereignLlm({
        systemPrompt: 'test',
        userPrompt: 'hello',
        baseUrl: 'https://api.openai.com/v1',
        vpcOnlyAi: true,
        piiRedaction: true,
      })
    ).rejects.toThrow(VpcOnlyAiViolationError);
  });
});

describe('Per-Tenant Autonomy Matrix', () => {
  it('blocks high-risk actions from auto-executing even under AUTONOMOUS mode', () => {
    const decision = evaluateAutonomyDecision({
      policy: {
        agentId: 'whatsapp-quote-agent',
        autonomyLevel: 'AUTONOMOUS',
        vpcOnlyAi: true,
        piiRedaction: true,
        allowedActions: [],
      },
      actionType: 'DISCOUNT_OVERRIDE',
      estimatedAmount: 500,
    });

    expect(decision.autoExecute).toBe(false);
    expect(decision.resultingStatus).toBe('PROPOSED');
  });

  it('enforces maxAutoAmount cap under AUTO_BOUNDED mode', () => {
    const policy = {
      agentId: 'whatsapp-quote-agent',
      autonomyLevel: 'AUTO_BOUNDED' as const,
      vpcOnlyAi: true,
      piiRedaction: true,
      maxAutoAmount: 5000,
      allowedActions: ['QUOTE_DRAFT_CREATE'],
    };

    expect(
      evaluateAutonomyDecision({
        policy,
        actionType: 'QUOTE_DRAFT_CREATE',
        estimatedAmount: 2300,
      }).resultingStatus
    ).toBe('EXECUTED');

    expect(
      evaluateAutonomyDecision({
        policy,
        actionType: 'QUOTE_DRAFT_CREATE',
        estimatedAmount: 9500,
      }).resultingStatus
    ).toBe('PROPOSED');
  });
});

describe('Top 3 Grounded Agents', () => {
  const defaultPolicy = {
    agentId: 'whatsapp-quote-agent',
    autonomyLevel: 'PROPOSE_APPROVE' as const,
    vpcOnlyAi: true,
    piiRedaction: true,
    allowedActions: [],
  };

  it('whatsapp-quote-agent computes exact deterministic VAT and totals and redacts PII', async () => {
    const res = await runGroundedAgent({
      agentId: 'whatsapp-quote-agent',
      policy: defaultPolicy,
      input: {
        customerName: 'Al-Majd Trading',
        customerPhone: '+966501234567',
        currency: 'SAR',
        items: [
          { sku: 'CRM-PRO', description: 'CRM Seat', quantity: 10, unitPrice: 100 },
        ],
      },
    });

    expect(res.status).toBe('PROPOSED');
    expect(res.proposedPayload.subtotal).toBe(1000);
    expect(res.proposedPayload.vatAmount).toBe(150);
    expect(res.proposedPayload.total).toBe(1150);
    expect(res.vpcEnforced).toBe(true);
    expect(res.piiRedactedCount).toBeGreaterThanOrEqual(1);
  });

  it('followup-agent flags stale high-value deals with HIGH priority and deterministic due date', async () => {
    const res = await runGroundedAgent({
      agentId: 'followup-agent',
      policy: { ...defaultPolicy, agentId: 'followup-agent' },
      input: {
        dealId: 'deal_99',
        dealName: 'Riyadh Bank Expansion',
        amount: 120000,
        currency: 'SAR',
        daysSinceLastTouch: 16,
        contactEmail: 'vp@riyadhbank.sa',
      },
    });

    expect(res.status).toBe('PROPOSED');
    expect(res.proposedPayload.priority).toBe('HIGH');
    expect(res.beforeSnapshot).toMatchObject({ dealId: 'deal_99', daysSinceLastTouch: 16 });
  });

  it('data-hygiene-agent canonicalizes KSA/Egypt phones and email casing with beforeSnapshot for 1-click undo', async () => {
    const res = await runGroundedAgent({
      agentId: 'data-hygiene-agent',
      policy: { ...defaultPolicy, agentId: 'data-hygiene-agent', autonomyLevel: 'AUTO_BOUNDED' },
      input: {
        entity: 'Contact',
        recordId: 'cnt_1',
        record: {
          email: '  CFO@Acme.EG ',
          phone: '01012345678',
          countryCode: 'eg',
        },
      },
    });

    expect(res.status).toBe('EXECUTED');
    expect(res.afterSnapshot.email).toBe('cfo@acme.eg');
    expect(res.afterSnapshot.phone).toBe('+201012345678');
    expect(res.afterSnapshot.countryCode).toBe('EG');
    expect(res.beforeSnapshot).toMatchObject({ email: '  CFO@Acme.EG ', phone: '01012345678' });
  });
});
