import { NexusError } from '@nexus/service-utils';
import { redactPii, restorePii } from './pii-redaction.js';

/**
 * VPC-First Sovereign AI Gateway (v2.0 Day 6).
 *
 * Calls any OpenAI-compatible inference server (vLLM, Ollama, LM Studio, or
 * self-hosted LiteLLM proxy) with two hard enterprise security controls:
 * 1. `VPC_ONLY_AI` egress lock: refuses any public internet host when enabled
 *    (either globally via `process.env.VPC_ONLY_AI === 'true'` or per-tenant).
 * 2. Automatic PII Redaction Proxy before egress + reversible restore on return.
 */

export class VpcOnlyAiViolationError extends NexusError {
  constructor(url: string) {
    super(
      'VPC_ONLY_AI_VIOLATION',
      `VPC_ONLY_AI policy blocked outbound inference to non-private host: ${url}`,
      403
    );
  }
}

export type SovereignLlmRequest = {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  vpcOnlyAi: boolean;
  piiRedaction: boolean;
  maxTokens?: number;
  temperature?: number;
};

export type SovereignLlmResponse = {
  content: string;
  modelUsed: string;
  vpcEnforced: boolean;
  piiRedactedCount: number;
  simulated: boolean;
};

/**
 * Returns true ONLY if `rawUrl` targets loopback, RFC1918 private IPs, link-local,
 * or single-label / `.internal` / `.local` / `.cluster.local` VPC service DNS names.
 */
export function isPrivateVpcEndpoint(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) return false;

  // Loopback & IPv6 loopback
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    return true;
  }

  // RFC1918 IPv4 private ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 (CGNAT/Tailscale)
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // Single-label Docker/Kubernetes service hostnames (e.g. "vllm", "ollama", "llm-gateway")
  if (!host.includes('.')) {
    return true;
  }

  // Private VPC DNS suffixes
  if (
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.svc') ||
    host.endsWith('.cluster.local') ||
    host.endsWith('.vpc')
  ) {
    return true;
  }

  return false;
}

export async function callSovereignLlm(req: SovereignLlmRequest): Promise<SovereignLlmResponse> {
  const globalVpcLock = process.env.VPC_ONLY_AI === 'true';
  const vpcEnforced = globalVpcLock || req.vpcOnlyAi;

  const configuredBaseUrl =
    req.baseUrl ??
    process.env.VPC_LLM_BASE_URL ??
    (vpcEnforced ? undefined : process.env.EXTERNAL_LLM_BASE_URL);

  const model = req.model ?? process.env.VPC_LLM_MODEL ?? 'nexus-deterministic-v2';

  let safePrompt = req.userPrompt;
  let tokenMap: Record<string, string> = {};
  let piiRedactedCount = 0;

  if (req.piiRedaction) {
    const red = redactPii(req.userPrompt);
    safePrompt = red.redactedText;
    tokenMap = red.tokenMap;
    piiRedactedCount = red.redactedCount;
  }

  if (!configuredBaseUrl) {
    return {
      content: restorePii(
        `[Deterministic Sovereign Runtime] Evaluated request safely inside VPC (${piiRedactedCount} PII token(s) redacted).`,
        tokenMap
      ),
      modelUsed: model,
      vpcEnforced,
      piiRedactedCount,
      simulated: true,
    };
  }

  if (vpcEnforced && !isPrivateVpcEndpoint(configuredBaseUrl)) {
    throw new VpcOnlyAiViolationError(configuredBaseUrl);
  }

  const endpoint = `${configuredBaseUrl.replace(/\/$/, '')}/chat/completions`;
  const apiKey = req.apiKey ?? process.env.VPC_LLM_API_KEY ?? process.env.EXTERNAL_LLM_API_KEY;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      temperature: req.temperature ?? 0.1,
      max_tokens: req.maxTokens ?? 512,
      messages: [
        { role: 'system', content: req.systemPrompt },
        { role: 'user', content: safePrompt },
      ],
    }),
  });

  if (!res.ok) {
    throw new NexusError(
      'AI_GATEWAY_ERROR',
      `Sovereign AI gateway returned HTTP ${res.status}`,
      502
    );
  }

  const json = (await res.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
  };
  const rawContent = json.choices?.[0]?.message?.content ?? '';

  return {
    content: req.piiRedaction ? restorePii(rawContent, tokenMap) : rawContent,
    modelUsed: json.model ?? model,
    vpcEnforced,
    piiRedactedCount,
    simulated: false,
  };
}
