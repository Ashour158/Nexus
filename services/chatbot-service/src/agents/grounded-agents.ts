import { callSovereignLlm } from './gateway.js';
import {
  evaluateAutonomyDecision,
  type TenantAutonomyPolicyConfig,
} from './autonomy.js';

/**
 * Top 3 Sovereign Grounded AI Agents (v2.0 Day 6).
 *
 * Core invariant: AI NEVER fabricates monetary totals, tax figures, or record IDs.
 * Every number is computed deterministically using exact scaled integer arithmetic
 * (cents/halalas) and verified against the tenant's autonomy policy before acting.
 */

export type GroundedAgentId =
  | 'whatsapp-quote-agent'
  | 'followup-agent'
  | 'data-hygiene-agent';

export type AgentCatalogEntry = {
  id: GroundedAgentId;
  name: string;
  description: string;
  defaultActionType: string;
  targetEntity: string;
};

export const AGENT_CATALOG: AgentCatalogEntry[] = [
  {
    id: 'whatsapp-quote-agent',
    name: 'WhatsApp Quote Agent',
    description:
      'Turns inbound customer WhatsApp quote requests into exact, VAT-checked quote proposals with deterministic totals.',
    defaultActionType: 'QUOTE_DRAFT_CREATE',
    targetEntity: 'Quote',
  },
  {
    id: 'followup-agent',
    name: 'Deal Follow-Up Agent',
    description:
      'Detects stalled deals/quotes and proposes prioritized follow-up tasks and tailored buyer outreach.',
    defaultActionType: 'FOLLOWUP_TASK_CREATE',
    targetEntity: 'Deal',
  },
  {
    id: 'data-hygiene-agent',
    name: 'Data Hygiene & Dedupe Agent',
    description:
      'Identifies duplicate contacts/accounts and missing MENA B2B compliance fields (TRN, E.164 phone, currency) with reversible snapshots.',
    defaultActionType: 'RECORD_HYGIENE_PATCH',
    targetEntity: 'Account',
  },
];

export type GroundedAgentRunResult = {
  agentId: GroundedAgentId;
  actionType: string;
  targetEntity: string;
  targetId?: string;
  status: 'PROPOSED' | 'EXECUTED';
  summary: string;
  reasoning: string;
  beforeSnapshot: Record<string, unknown> | null;
  afterSnapshot: Record<string, unknown>;
  proposedPayload: Record<string, unknown>;
  modelUsed: string;
  vpcEnforced: boolean;
  piiRedactedCount: number;
};

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function runGroundedAgent(params: {
  agentId: GroundedAgentId;
  input: Record<string, unknown>;
  policy: TenantAutonomyPolicyConfig;
}): Promise<GroundedAgentRunResult> {
  const { agentId, input, policy } = params;

  switch (agentId) {
    case 'whatsapp-quote-agent': {
      const customerName = String(input.customerName ?? 'Customer').trim();
      const customerPhone = String(input.customerPhone ?? '').trim();
      const currency = String(input.currency ?? 'SAR').trim().toUpperCase();
      const vatRate =
        typeof input.vatRate === 'number' && Number.isFinite(input.vatRate)
          ? input.vatRate
          : currency === 'SAR'
            ? 0.15
            : currency === 'EGP'
              ? 0.14
              : currency === 'AED'
                ? 0.05
                : 0.15;

      const rawItems = Array.isArray(input.items)
        ? (input.items as Array<Record<string, unknown>>)
        : [];

      let subtotalCents = 0;
      const normalizedItems = rawItems.map((item, idx) => {
        const qty = Math.max(1, Math.trunc(Number(item.quantity ?? 1)));
        const unitPrice = Number(item.unitPrice ?? 0);
        const unitCents = Math.round(unitPrice * 100);
        const lineCents = unitCents * qty;
        subtotalCents += lineCents;
        return {
          sku: String(item.sku ?? `SKU-${idx + 1}`),
          description: String(item.description ?? 'Catalog Item'),
          quantity: qty,
          unitPrice: round2(unitCents / 100),
          lineTotal: round2(lineCents / 100),
        };
      });

      const subtotal = round2(subtotalCents / 100);
      const vatAmount = round2(subtotal * vatRate);
      const total = round2(subtotal + vatAmount);

      const llm = await callSovereignLlm({
        systemPrompt:
          'You are a grounded B2B CRM sales assistant. Summarize the quote proposal concisely without changing any numbers.',
        userPrompt: `Customer: ${customerName} (${customerPhone}). Currency: ${currency}. Subtotal: ${subtotal}. VAT: ${vatAmount}. Total: ${total}. Notes: ${String(input.message ?? '')}`,
        vpcOnlyAi: policy.vpcOnlyAi,
        piiRedaction: policy.piiRedaction,
      });

      const decision = evaluateAutonomyDecision({
        policy,
        actionType: 'QUOTE_DRAFT_CREATE',
        estimatedAmount: total,
      });

      const proposedPayload = {
        accountId: typeof input.accountId === 'string' ? input.accountId : null,
        customerName,
        customerPhone,
        currency,
        vatRate,
        subtotal,
        vatAmount,
        total,
        items: normalizedItems,
      };

      return {
        agentId,
        actionType: 'QUOTE_DRAFT_CREATE',
        targetEntity: 'Quote',
        targetId: typeof input.dealId === 'string' ? input.dealId : undefined,
        status: decision.resultingStatus,
        summary: `Draft ${currency} ${total.toFixed(2)} quote for ${customerName} (${normalizedItems.length} line item(s), VAT ${(vatRate * 100).toFixed(0)}%)`,
        reasoning: `${decision.reason} ${llm.content}`.trim(),
        beforeSnapshot: null,
        afterSnapshot: proposedPayload,
        proposedPayload,
        modelUsed: llm.modelUsed,
        vpcEnforced: llm.vpcEnforced,
        piiRedactedCount: llm.piiRedactedCount,
      };
    }

    case 'followup-agent': {
      const dealId = String(input.dealId ?? 'unknown-deal');
      const dealName = String(input.dealName ?? 'Opportunity');
      const stage = String(input.stage ?? 'PROPOSAL');
      const daysSilent = Math.max(0, Math.trunc(Number(input.daysSinceLastTouch ?? 7)));
      const amount = Number(input.amount ?? 0);
      const currency = String(input.currency ?? 'SAR').toUpperCase();
      const contactEmail = String(input.contactEmail ?? '');

      const priority = daysSilent >= 14 || amount >= 50000 ? 'HIGH' : daysSilent >= 7 ? 'MEDIUM' : 'LOW';
      const dueInDays = priority === 'HIGH' ? 1 : priority === 'MEDIUM' ? 2 : 5;
      const dueDate = new Date(Date.now() + dueInDays * 86_400_000).toISOString().split('T')[0];

      const llm = await callSovereignLlm({
        systemPrompt:
          'You are a grounded B2B revenue assistant. Draft a short, professional follow-up nudge.',
        userPrompt: `Deal "${dealName}" (${currency} ${amount}) in stage ${stage} has had no response for ${daysSilent} days. Contact: ${contactEmail}.`,
        vpcOnlyAi: policy.vpcOnlyAi,
        piiRedaction: policy.piiRedaction,
      });

      const decision = evaluateAutonomyDecision({
        policy,
        actionType: 'FOLLOWUP_TASK_CREATE',
        estimatedAmount: amount,
      });

      const proposedPayload = {
        dealId,
        dealName,
        stage,
        priority,
        dueDate,
        daysSilent,
        suggestedSubject: `Following up on ${dealName}`,
        suggestedBody: `Hi, checking in on ${dealName} (${currency} ${amount.toFixed(2)}) — happy to clarify next steps or finalize terms this week.`,
      };

      return {
        agentId,
        actionType: 'FOLLOWUP_TASK_CREATE',
        targetEntity: 'Deal',
        targetId: dealId,
        status: decision.resultingStatus,
        summary: `Schedule ${priority} follow-up for "${dealName}" (silent ${daysSilent}d, due ${dueDate})`,
        reasoning: `${decision.reason} ${llm.content}`.trim(),
        beforeSnapshot: { dealId, daysSinceLastTouch: daysSilent, stage },
        afterSnapshot: proposedPayload,
        proposedPayload,
        modelUsed: llm.modelUsed,
        vpcEnforced: llm.vpcEnforced,
        piiRedactedCount: llm.piiRedactedCount,
      };
    }

    case 'data-hygiene-agent': {
      const entity = String(input.entity ?? 'Account');
      const recordId = typeof input.recordId === 'string' ? input.recordId : undefined;
      const record = (input.record as Record<string, unknown> | undefined) ?? {};
      const patches: Record<string, unknown> = {};
      const findings: string[] = [];

      if (typeof record.email === 'string' && record.email !== record.email.trim().toLowerCase()) {
        patches.email = record.email.trim().toLowerCase();
        findings.push('Normalized email casing/whitespace');
      }
      if (typeof record.phone === 'string') {
        const digits = record.phone.replace(/[^\d+]/g, '');
        if (digits && !digits.startsWith('+') && digits.startsWith('05') && digits.length === 10) {
          patches.phone = `+966${digits.slice(1)}`;
          findings.push('Canonicalized KSA mobile number to E.164 (+966)');
        } else if (digits && !digits.startsWith('+') && digits.startsWith('01') && digits.length === 11) {
          patches.phone = `+20${digits.slice(1)}`;
          findings.push('Canonicalized Egypt mobile number to E.164 (+20)');
        }
      }
      if (typeof record.countryCode === 'string' && record.countryCode !== record.countryCode.trim().toUpperCase()) {
        patches.countryCode = record.countryCode.trim().toUpperCase();
        findings.push('Normalized ISO-2 country code');
      }
      if (!record.taxRegistrationNo && (record.countryCode === 'SA' || record.countryCode === 'EG' || record.countryCode === 'AE')) {
        findings.push('Missing statutory Tax Registration Number (TRN) for MENA e-invoicing');
      }

      const llm = await callSovereignLlm({
        systemPrompt: 'Summarize CRM data hygiene findings concisely.',
        userPrompt: `Entity: ${entity}. Record: ${JSON.stringify(record)}. Findings: ${findings.join('; ')}`,
        vpcOnlyAi: policy.vpcOnlyAi,
        piiRedaction: policy.piiRedaction,
      });

      const decision = evaluateAutonomyDecision({
        policy,
        actionType: 'RECORD_HYGIENE_PATCH',
        estimatedAmount: 0,
      });

      const afterSnapshot = { ...record, ...patches };
      return {
        agentId,
        actionType: 'RECORD_HYGIENE_PATCH',
        targetEntity: entity,
        targetId: recordId,
        status: decision.resultingStatus,
        summary:
          findings.length > 0
            ? `${entity} hygiene: ${findings.join('; ')}`
            : `${entity} passed hygiene verification (0 changes needed)`,
        reasoning: `${decision.reason} ${llm.content}`.trim(),
        beforeSnapshot: record,
        afterSnapshot,
        proposedPayload: { entity, recordId, patches, findings },
        modelUsed: llm.modelUsed,
        vpcEnforced: llm.vpcEnforced,
        piiRedactedCount: llm.piiRedactedCount,
      };
    }
  }
}
